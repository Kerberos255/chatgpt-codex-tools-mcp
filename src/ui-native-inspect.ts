// Windows native UIA inspection + resized/compressed capture (C# 5 for .NET 4.x / PowerShell 5.1).
export const NATIVE_UI_INSPECT_SOURCE = String.raw`
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Drawing;
using System.Drawing.Drawing2D;
using System.Drawing.Imaging;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;
using System.Web.Script.Serialization;
using System.Windows.Automation;
using System.Windows.Forms;

public sealed class CtmUiDesktopInfo {
  public string inputDesktop;
  public string threadDesktop;
  public int session;
  public uint consoleSession;
  public int desktopError;
}

public sealed class CtmUiException : Exception {
  public string code;
  public string stage;
  public int win32Error;
  public CtmUiDesktopInfo diagnostics;
  public CtmUiException(string code, string stage, string message, int error, CtmUiDesktopInfo info) : base(message) {
    this.code = code; this.stage = stage; this.win32Error = error; this.diagnostics = info;
  }
}

public sealed class CtmWindowEntry {
  public long hwnd;
  public string title;
  public int pid;
  public string processName;
  public int left;
  public int top;
  public int width;
  public int height;
  public bool minimized;
  public bool foreground;
}

public sealed class CtmUiNode {
  public string id;
  public string type;
  public string name;
  public string automationId;
  public string value;
  public bool enabled;
  public bool focused;
  public int depth;
  public int[] rect;
  public int[] rel;
}

public sealed class CtmUiInspectResult {
  public string mode;
  public string dpiMode;
  public long windowHandle;
  public string windowTitle;
  public bool includeScreenshot;
  public string format;
  public string method;
  public int left;
  public int top;
  public int captureWidth;
  public int captureHeight;
  public int imageWidth;
  public int imageHeight;
  public double scaleFactor;
  public List<CtmWindowEntry> windows;
  public List<CtmUiNode> tree;
  public bool treeTruncated;
}

public static partial class CtmUiEngine {
  [StructLayout(LayoutKind.Sequential)] public struct RECT { public int Left, Top, Right, Bottom; }
  delegate bool EnumWindowsProc(IntPtr hwnd, IntPtr parameter);

  [DllImport("user32.dll", SetLastError = true)] static extern IntPtr SetThreadDpiAwarenessContext(IntPtr context);
  [DllImport("user32.dll", SetLastError = true)] static extern bool SetProcessDPIAware();
  [DllImport("user32.dll", SetLastError = true)] static extern bool GetWindowRect(IntPtr hwnd, out RECT rect);
  [DllImport("user32.dll")] static extern bool IsWindow(IntPtr hwnd);
  [DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr hwnd);
  [DllImport("user32.dll")] static extern bool IsIconic(IntPtr hwnd);
  [DllImport("user32.dll")] static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] static extern bool SetForegroundWindow(IntPtr hwnd);
  [DllImport("user32.dll")] static extern bool ShowWindow(IntPtr hwnd, int nCmdShow);
  [DllImport("user32.dll", SetLastError = true)] static extern uint GetWindowThreadProcessId(IntPtr hwnd, out uint pid);
  [DllImport("kernel32.dll", SetLastError = true)] static extern bool ProcessIdToSessionId(uint pid, out uint session);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern int GetWindowText(IntPtr hwnd, StringBuilder text, int capacity);
  [DllImport("user32.dll")] static extern bool EnumWindows(EnumWindowsProc callback, IntPtr parameter);
  [DllImport("user32.dll", SetLastError = true)] static extern IntPtr GetDC(IntPtr hwnd);
  [DllImport("user32.dll")] static extern int ReleaseDC(IntPtr hwnd, IntPtr dc);
  [DllImport("user32.dll", SetLastError = true)] static extern bool PrintWindow(IntPtr hwnd, IntPtr dc, uint flags);
  [DllImport("gdi32.dll", SetLastError = true)] static extern bool BitBlt(IntPtr dest, int x, int y, int width, int height, IntPtr src, int sx, int sy, uint operation);
  [DllImport("user32.dll", SetLastError = true)] static extern IntPtr OpenInputDesktop(uint flags, bool inherit, uint access);
  [DllImport("user32.dll")] static extern bool CloseDesktop(IntPtr desktop);
  [DllImport("user32.dll")] static extern IntPtr GetThreadDesktop(uint thread);
  [DllImport("kernel32.dll")] static extern uint GetCurrentThreadId();
  [DllImport("kernel32.dll")] static extern uint WTSGetActiveConsoleSessionId();
  [DllImport("user32.dll", CharSet = CharSet.Unicode, SetLastError = true)] static extern bool GetUserObjectInformation(IntPtr handle, int index, StringBuilder value, int capacity, out int needed);
  [DllImport("dwmapi.dll")] static extern int DwmGetWindowAttribute(IntPtr hwnd, int attr, out int value, int size);

  static string DesktopName(IntPtr handle) {
    if (handle == IntPtr.Zero) return null;
    int needed; var value = new StringBuilder(256);
    return GetUserObjectInformation(handle, 2, value, value.Capacity * 2, out needed) ? value.ToString() : null;
  }

  public static CtmUiDesktopInfo DesktopInfo() {
    var info = new CtmUiDesktopInfo { session = Process.GetCurrentProcess().SessionId, consoleSession = WTSGetActiveConsoleSessionId() };
    info.threadDesktop = DesktopName(GetThreadDesktop(GetCurrentThreadId()));
    IntPtr input = OpenInputDesktop(0, false, 0x0001);
    if (input == IntPtr.Zero) info.desktopError = Marshal.GetLastWin32Error();
    else { try { info.inputDesktop = DesktopName(input); } finally { CloseDesktop(input); } }
    return info;
  }

  public static void CheckDesktop(CtmUiDesktopInfo info) {
    if (info.desktopError != 0 || String.IsNullOrEmpty(info.inputDesktop))
      throw new CtmUiException("DESKTOP_UNAVAILABLE", "OpenInputDesktop", "The current input desktop could not be inspected.", info.desktopError, info);
    if (!String.Equals(info.inputDesktop, info.threadDesktop, StringComparison.OrdinalIgnoreCase))
      throw new CtmUiException("DESKTOP_UNAVAILABLE", "OpenInputDesktop", "The input desktop differs from this process's desktop.", 0, info);
  }

  static IntPtr EnableDpi(out string dpiMode) {
    dpiMode = "per-monitor-v2";
    try {
      IntPtr prev = SetThreadDpiAwarenessContext(new IntPtr(-4));
      if (prev == IntPtr.Zero) throw new CtmUiException("DPI_UNAVAILABLE", "dpi", "Could not enable physical-pixel DPI awareness.", Marshal.GetLastWin32Error(), null);
      return prev;
    } catch (EntryPointNotFoundException) {
      if (!SetProcessDPIAware()) throw new CtmUiException("DPI_UNAVAILABLE", "dpi", "Could not enable DPI awareness.", Marshal.GetLastWin32Error(), null);
      dpiMode = "system-aware";
      return IntPtr.Zero;
    }
  }

  static bool SameSession(IntPtr hwnd, int session) {
    uint pid, owner; GetWindowThreadProcessId(hwnd, out pid);
    return pid != 0 && ProcessIdToSessionId(pid, out owner) && owner == (uint)session;
  }

  static bool IsCloaked(IntPtr hwnd) {
    try {
      int cloaked = 0;
      if (DwmGetWindowAttribute(hwnd, 14, out cloaked, 4) == 0 && cloaked != 0) return true;
    } catch { }
    return false;
  }

  static string Title(IntPtr hwnd) {
    var value = new StringBuilder(2048); GetWindowText(hwnd, value, value.Capacity); return value.ToString();
  }

  static string ProcessNameForPid(int pid) {
    try { using (var p = Process.GetProcessById(pid)) return p.ProcessName; } catch { return ""; }
  }

  static List<CtmWindowEntry> ListWindows(CtmUiDesktopInfo info, int limit) {
    var list = new List<CtmWindowEntry>();
    IntPtr fg = GetForegroundWindow();
    EnumWindows(delegate(IntPtr hwnd, IntPtr unused) {
      if (!IsWindowVisible(hwnd) || !SameSession(hwnd, info.session) || IsCloaked(hwnd)) return true;
      string title = Title(hwnd);
      if (String.IsNullOrWhiteSpace(title)) return true;
      RECT r;
      if (!GetWindowRect(hwnd, out r)) return true;
      bool minimized = IsIconic(hwnd);
      int w = r.Right - r.Left, h = r.Bottom - r.Top;
      if (!minimized && (w <= 1 || h <= 1)) return true;
      uint pid; GetWindowThreadProcessId(hwnd, out pid);
      list.Add(new CtmWindowEntry {
        hwnd = hwnd.ToInt64(),
        title = title.Length > 240 ? title.Substring(0, 240) : title,
        pid = (int)pid,
        processName = ProcessNameForPid((int)pid),
        left = r.Left, top = r.Top, width = Math.Max(0, w), height = Math.Max(0, h),
        minimized = minimized,
        foreground = (hwnd == fg)
      });
      return true;
    }, IntPtr.Zero);
    list.Sort(delegate(CtmWindowEntry a, CtmWindowEntry b) {
      if (a.foreground != b.foreground) return a.foreground ? -1 : 1;
      if (a.minimized != b.minimized) return a.minimized ? 1 : -1;
      return String.Compare(a.title, b.title, StringComparison.OrdinalIgnoreCase);
    });
    if (list.Count > limit) list.RemoveRange(limit, list.Count - limit);
    return list;
  }

  static IntPtr FindWindow(long handle, string title, CtmUiDesktopInfo info, bool allowMinimized) {
    IntPtr selected = new IntPtr(handle);
    if (handle == 0) {
      if (String.IsNullOrWhiteSpace(title))
        throw new CtmUiException("INVALID_REQUEST", "window", "windowTitle or windowHandle is required.", 0, info);
      var matches = new List<IntPtr>();
      EnumWindows(delegate(IntPtr hwnd, IntPtr unused) {
        if (IsWindowVisible(hwnd) && !IsCloaked(hwnd) && SameSession(hwnd, info.session) &&
            Title(hwnd).IndexOf(title, StringComparison.OrdinalIgnoreCase) >= 0) matches.Add(hwnd);
        return true;
      }, IntPtr.Zero);
      if (matches.Count != 1)
        throw new CtmUiException(matches.Count == 0 ? "WINDOW_NOT_FOUND" : "AMBIGUOUS_WINDOW", "window",
          matches.Count == 0 ? "No visible window in this session matched the requested title." : "Several windows matched; specify windowHandle to select one.", 0, info);
      selected = matches[0];
    }
    if (!IsWindow(selected) || !SameSession(selected, info.session))
      throw new CtmUiException("WINDOW_NOT_FOUND", "window", "The requested window does not exist in this process's session.", 0, info);
    if (!IsWindowVisible(selected) || (!allowMinimized && IsIconic(selected)))
      throw new CtmUiException("WINDOW_UNAVAILABLE", "window", "The requested window is hidden or minimized.", 0, info);
    return selected;
  }

  static void BoundsCheck(int width, int height) {
    if (width <= 0 || height <= 0 || width > 20000 || height > 20000 || (long)width * height > 50000000)
      throw new CtmUiException("INVALID_BOUNDS", "bounds", "Capture dimensions must be positive and at most 50 million pixels.", 0, null);
  }

  static string ShortControlType(ControlType ct) {
    if (ct == null || String.IsNullOrEmpty(ct.ProgrammaticName)) return "Unknown";
    string name = ct.ProgrammaticName;
    return name.StartsWith("ControlType.") ? name.Substring(12) : name;
  }

  static string TrimCap(string value, int maxLen) {
    if (String.IsNullOrEmpty(value)) return null;
    string cleaned = value.Replace("\r", " ").Replace("\n", " ").Trim();
    if (cleaned.Length == 0) return null;
    return cleaned.Length > maxLen ? cleaned.Substring(0, maxLen) : cleaned;
  }

  static bool IsContainerType(string type) {
    return type == "Pane" || type == "Group" || type == "Custom" || type == "ToolBar" || type == "Document" || type == "Window";
  }

  static string SafeValue(AutomationElement el) {
    try {
      if (el.Current.IsPassword) return null;
      object patternObj;
      if (el.TryGetCurrentPattern(ValuePattern.Pattern, out patternObj)) {
        var vp = patternObj as ValuePattern;
        if (vp != null) return TrimCap(vp.Current.Value, 120);
      }
    } catch { }
    return null;
  }

  static List<CtmUiNode> WalkTree(IntPtr hwnd, Rectangle winBounds, int maxDepth, int maxNodes, out bool truncated) {
    truncated = false;
    var nodes = new List<CtmUiNode>();
    if (hwnd == IntPtr.Zero) return nodes;
    AutomationElement root = null;
    try { root = AutomationElement.FromHandle(hwnd); } catch { return nodes; }
    if (root == null) return nodes;

    var walker = TreeWalker.ControlViewWalker;
    var visited = 0;
    var maxVisit = Math.Max(maxNodes * 8, 600);
    bool isTruncated = false;

    Action<AutomationElement, int> visit = null;
    visit = delegate(AutomationElement el, int depth) {
      if (nodes.Count >= maxNodes || visited >= maxVisit) { isTruncated = true; return; }
      visited++;
      string type = "Unknown", name = null, autoId = null, val = null;
      bool enabled = true, focused = false, offscreen = false;
      int bx = 0, by = 0, bw = 0, bh = 0;
      bool hasRect = false;
      try {
        var cur = el.Current;
        type = ShortControlType(cur.ControlType);
        name = TrimCap(cur.Name, 160);
        autoId = TrimCap(cur.AutomationId, 120);
        enabled = cur.IsEnabled;
        focused = cur.HasKeyboardFocus;
        offscreen = cur.IsOffscreen;
        var br = cur.BoundingRectangle;
        if (!br.IsEmpty && !Double.IsInfinity(br.X) && !Double.IsInfinity(br.Y) &&
            !Double.IsNaN(br.Width) && !Double.IsNaN(br.Height) && br.Width > 0 && br.Height > 0) {
          bx = (int)Math.Round(br.X); by = (int)Math.Round(br.Y);
          bw = (int)Math.Round(br.Width); bh = (int)Math.Round(br.Height);
          hasRect = true;
        }
        val = SafeValue(el);
      } catch { return; }

      bool emit = depth == 0 || !IsContainerType(type) || name != null || autoId != null || val != null || focused;
      if (emit && (!offscreen || depth == 0)) {
        nodes.Add(new CtmUiNode {
          id = "n" + (nodes.Count + 1), type = type, name = name, automationId = autoId, value = val,
          enabled = enabled, focused = focused, depth = depth,
          rect = hasRect ? new int[] { bx, by, bw, bh } : null,
          rel = hasRect ? new int[] { bx - winBounds.Left, by - winBounds.Top, bw, bh } : null
        });
      }
      if (depth >= maxDepth) return;

      AutomationElement child = null;
      try { child = walker.GetFirstChild(el); } catch { child = null; }
      while (child != null) {
        if (nodes.Count >= maxNodes || visited >= maxVisit) { isTruncated = true; break; }
        visit(child, depth + 1);
        try { child = walker.GetNextSibling(child); } catch { break; }
      }
    };

    visit(root, 0);
    truncated = isTruncated;
    return nodes;
  }

  static bool TryFindControlRect(IntPtr hwnd, string automationId, string name, string controlType, out Rectangle foundRect, out string label) {
    foundRect = Rectangle.Empty;
    label = null;
    AutomationElement root = null;
    try { root = AutomationElement.FromHandle(hwnd); } catch { return false; }
    if (root == null) return false;

    var walker = TreeWalker.ControlViewWalker;
    var queue = new Queue<KeyValuePair<AutomationElement, int>>();
    queue.Enqueue(new KeyValuePair<AutomationElement, int>(root, 0));
    int visited = 0;
    while (queue.Count > 0 && visited < 1500) {
      var item = queue.Dequeue();
      visited++;
      AutomationElement el = item.Key;
      int depth = item.Value;
      try {
        var cur = el.Current;
        string ct = ShortControlType(cur.ControlType);
        string elName = cur.Name ?? "";
        string elId = cur.AutomationId ?? "";
        bool matchId = String.IsNullOrEmpty(automationId) || String.Equals(elId, automationId, StringComparison.OrdinalIgnoreCase);
        bool matchName = String.IsNullOrEmpty(name) || elName.IndexOf(name, StringComparison.OrdinalIgnoreCase) >= 0;
        bool matchType = String.IsNullOrEmpty(controlType) || String.Equals(ct, controlType, StringComparison.OrdinalIgnoreCase);
        if (depth > 0 && matchId && matchName && matchType) {
          var br = cur.BoundingRectangle;
          if (!br.IsEmpty && !Double.IsInfinity(br.X) && !Double.IsInfinity(br.Y) && br.Width >= 2 && br.Height >= 2) {
            foundRect = new Rectangle((int)Math.Round(br.X), (int)Math.Round(br.Y), (int)Math.Round(br.Width), (int)Math.Round(br.Height));
            label = ct + (String.IsNullOrEmpty(elName) ? "" : " \"" + TrimCap(elName, 60) + "\"") + (String.IsNullOrEmpty(elId) ? "" : " #" + elId);
            return true;
          }
        }
        if (depth < 8) {
          AutomationElement child = null;
          try { child = walker.GetFirstChild(el); } catch { child = null; }
          while (child != null) {
            queue.Enqueue(new KeyValuePair<AutomationElement, int>(child, depth + 1));
            try { child = walker.GetNextSibling(child); } catch { break; }
          }
        }
      } catch { }
    }
    return false;
  }

  static void SaveBitmap(Bitmap source, string outputPath, string format, int quality, int maxWidth, out int outW, out int outH, out double scaleFactor) {
    Bitmap toSave = source;
    bool ownsResized = false;
    outW = source.Width;
    outH = source.Height;
    scaleFactor = 1.0;

    if (maxWidth > 0 && source.Width > maxWidth) {
      scaleFactor = (double)maxWidth / (double)source.Width;
      outW = maxWidth;
      outH = Math.Max(1, (int)Math.Round(source.Height * scaleFactor));
      var resized = new Bitmap(outW, outH, PixelFormat.Format24bppRgb);
      using (var g = Graphics.FromImage(resized)) {
        g.InterpolationMode = InterpolationMode.HighQualityBicubic;
        g.SmoothingMode = SmoothingMode.HighQuality;
        g.PixelOffsetMode = PixelOffsetMode.HighQuality;
        g.CompositingQuality = CompositingQuality.HighQuality;
        g.DrawImage(source, 0, 0, outW, outH);
      }
      toSave = resized;
      ownsResized = true;
    }

    try {
      if (String.Equals(format, "jpeg", StringComparison.OrdinalIgnoreCase)) {
        ImageCodecInfo jpegCodec = null;
        foreach (var codec in ImageCodecInfo.GetImageEncoders()) {
          if (String.Equals(codec.MimeType, "image/jpeg", StringComparison.OrdinalIgnoreCase)) { jpegCodec = codec; break; }
        }
        if (jpegCodec == null) throw new CtmUiException("CAPTURE_FAILED", "encode", "JPEG encoder unavailable.", 0, null);
        using (var ep = new EncoderParameters(1)) {
          long q = Math.Max(30, Math.Min(100, quality));
          ep.Param[0] = new EncoderParameter(System.Drawing.Imaging.Encoder.Quality, q);
          toSave.Save(outputPath, jpegCodec, ep);
        }
      } else {
        toSave.Save(outputPath, ImageFormat.Png);
      }
    } finally {
      if (ownsResized) toSave.Dispose();
    }
  }

  static int IntField(Dictionary<string, object> d, string key, int fallback) {
    object v; if (d == null || !d.TryGetValue(key, out v) || v == null) return fallback; return Convert.ToInt32(v);
  }
  static long LongField(Dictionary<string, object> d, string key, long fallback) {
    object v; if (d == null || !d.TryGetValue(key, out v) || v == null) return fallback; return Convert.ToInt64(v);
  }
  static bool BoolField(Dictionary<string, object> d, string key, bool fallback) {
    object v; if (d == null || !d.TryGetValue(key, out v) || v == null) return fallback; return Convert.ToBoolean(v);
  }
  static string StrField(Dictionary<string, object> d, string key, string fallback) {
    object v; if (d == null || !d.TryGetValue(key, out v) || v == null) return fallback; return Convert.ToString(v);
  }

  public static string RunJson(string requestJson) {
    var serializer = new JavaScriptSerializer();
    serializer.MaxJsonLength = 16 * 1024 * 1024;
    var req = serializer.Deserialize<Dictionary<string, object>>(requestJson);
    string op = StrField(req, "op", "");
    try {
      if (op == "inspect") {
        return serializer.Serialize(new Dictionary<string, object> { { "ok", true }, { "data", RunInspect(req) } });
      }
      if (op == "act") {
        return serializer.Serialize(new Dictionary<string, object> { { "ok", true }, { "data", RunAct(req) } });
      }
      throw new CtmUiException("INVALID_REQUEST", "op", "Unsupported operation: " + op, 0, null);
    } catch (CtmUiException ex) {
      return serializer.Serialize(new Dictionary<string, object> {
        { "ok", false },
        { "error", new Dictionary<string, object> {
          { "code", ex.code }, { "stage", ex.stage }, { "message", ex.Message },
          { "win32Error", ex.win32Error }, { "diagnostics", ex.diagnostics }
        } }
      });
    }
  }

  static CtmUiInspectResult RunInspect(Dictionary<string, object> req) {
    string dpiMode;
    IntPtr prevDpi = EnableDpi(out dpiMode);
    try {
      var info = DesktopInfo(); CheckDesktop(info);
      string mode = StrField(req, "mode", "desktop");
      int monitor = IntField(req, "monitor", 0);
      long handle = LongField(req, "windowHandle", 0);
      string title = StrField(req, "windowTitle", "");
      bool crop = BoolField(req, "crop", false);
      int x = IntField(req, "x", 0), y = IntField(req, "y", 0), w = IntField(req, "width", 0), h = IntField(req, "height", 0);
      bool includeScreenshot = BoolField(req, "includeScreenshot", true);
      string format = StrField(req, "format", "jpeg");
      int quality = IntField(req, "quality", 82);
      int maxWidth = IntField(req, "maxWidth", 0);
      string outputPath = StrField(req, "outputPath", "");
      bool includeTree = BoolField(req, "includeTree", true);
      int treeDepth = Math.Max(1, Math.Min(8, IntField(req, "treeDepth", 4)));
      int maxNodes = Math.Max(1, Math.Min(400, IntField(req, "maxNodes", 150)));
      string elementAutoId = StrField(req, "automationId", "");
      string elementName = StrField(req, "elementName", "");

      var res = new CtmUiInspectResult {
        mode = mode, dpiMode = dpiMode, includeScreenshot = includeScreenshot,
        format = includeScreenshot ? format : null, scaleFactor = 1.0
      };

      IntPtr targetWindow = IntPtr.Zero;
      Rectangle winBounds = Rectangle.Empty;
      Rectangle captureBounds = Rectangle.Empty;
      Rectangle selection = Rectangle.Empty;
      bool useWindowCapture = false;

      if (mode == "windows" || mode == "desktop" || mode == "monitor") {
        res.windows = ListWindows(info, 50);
      }

      if (mode == "window") {
        targetWindow = FindWindow(handle, title, info, false);
        RECT wr;
        if (!GetWindowRect(targetWindow, out wr))
          throw new CtmUiException("CAPTURE_FAILED", "GetWindowRect", "GetWindowRect failed.", Marshal.GetLastWin32Error(), info);
        winBounds = Rectangle.FromLTRB(wr.Left, wr.Top, wr.Right, wr.Bottom);
        BoundsCheck(winBounds.Width, winBounds.Height);
        res.windowHandle = targetWindow.ToInt64();
        res.windowTitle = Title(targetWindow);
        useWindowCapture = true;
        captureBounds = winBounds;
        if (!crop && (!String.IsNullOrEmpty(elementAutoId) || !String.IsNullOrEmpty(elementName))) {
          Rectangle ctrlRect; string ctrlLabel;
          if (!TryFindControlRect(targetWindow, elementAutoId, elementName, null, out ctrlRect, out ctrlLabel))
            throw new CtmUiException("CONTROL_NOT_FOUND", "uia", "No matching UI control found in target window.", 0, info);
          int cx = Math.Max(0, ctrlRect.Left - winBounds.Left);
          int cy = Math.Max(0, ctrlRect.Top - winBounds.Top);
          int cw = Math.Min(winBounds.Width - cx, ctrlRect.Width);
          int ch = Math.Min(winBounds.Height - cy, ctrlRect.Height);
          if (cw <= 0 || ch <= 0)
            throw new CtmUiException("INVALID_BOUNDS", "crop", "Matched control bounds lie outside the window.", 0, info);
          crop = true;
          selection = new Rectangle(cx, cy, cw, ch);
        } else if (crop) {
          BoundsCheck(w, h);
          if (x < 0 || y < 0 || (long)x + w > winBounds.Width || (long)y + h > winBounds.Height)
            throw new CtmUiException("INVALID_BOUNDS", "crop", "Window crop must fit inside the selected window in physical pixels.", 0, info);
          selection = new Rectangle(x, y, w, h);
        } else {
          selection = new Rectangle(0, 0, winBounds.Width, winBounds.Height);
        }
      } else {
        IntPtr fg = GetForegroundWindow();
        if (fg != IntPtr.Zero && IsWindowVisible(fg) && SameSession(fg, info.session)) {
          RECT fr;
          if (GetWindowRect(fg, out fr) && fr.Right > fr.Left && fr.Bottom > fr.Top) {
            targetWindow = fg;
            winBounds = Rectangle.FromLTRB(fr.Left, fr.Top, fr.Right, fr.Bottom);
            res.windowHandle = fg.ToInt64();
            res.windowTitle = Title(fg);
          }
        }
        if (mode == "desktop" || mode == "windows") {
          captureBounds = SystemInformation.VirtualScreen;
        } else if (mode == "monitor") {
          var screens = Screen.AllScreens;
          if (monitor < 0 || monitor >= screens.Length)
            throw new CtmUiException("INVALID_BOUNDS", "monitor", "Monitor index is out of range.", 0, info);
          captureBounds = screens[monitor].Bounds;
        } else if (mode == "region") {
          BoundsCheck(w, h);
          captureBounds = new Rectangle(x, y, w, h);
          var desktop = SystemInformation.VirtualScreen;
          if (x < desktop.Left || y < desktop.Top || (long)x + w > desktop.Right || (long)y + h > desktop.Bottom)
            throw new CtmUiException("INVALID_BOUNDS", "region", "Screen region must fit inside the virtual desktop in physical pixels.", 0, info);
        } else {
          throw new CtmUiException("INVALID_REQUEST", "mode", "Unsupported inspect mode.", 0, info);
        }
      }

      if (includeTree && mode != "windows" && targetWindow != IntPtr.Zero) {
        bool truncated;
        res.tree = WalkTree(targetWindow, winBounds, treeDepth, maxNodes, out truncated);
        res.treeTruncated = truncated;
      }

      if (includeScreenshot) {
        if (String.IsNullOrEmpty(outputPath))
          throw new CtmUiException("INVALID_REQUEST", "output", "outputPath is required when includeScreenshot is true.", 0, info);
        BoundsCheck(captureBounds.Width, captureBounds.Height);
        using (var bitmap = new Bitmap(captureBounds.Width, captureBounds.Height, PixelFormat.Format24bppRgb)) {
          using (var graphics = Graphics.FromImage(bitmap)) {
            IntPtr dc = graphics.GetHdc();
            try {
              if (useWindowCapture) {
                if (!PrintWindow(targetWindow, dc, 2))
                  throw new CtmUiException("CAPTURE_FAILED", "PrintWindow", "PrintWindow failed.", Marshal.GetLastWin32Error(), info);
              } else {
                IntPtr screen = GetDC(IntPtr.Zero);
                if (screen == IntPtr.Zero)
                  throw new CtmUiException("CAPTURE_FAILED", "GetDC", "GetDC failed.", Marshal.GetLastWin32Error(), info);
                try {
                  if (!BitBlt(dc, 0, 0, captureBounds.Width, captureBounds.Height, screen, captureBounds.Left, captureBounds.Top, 0x40CC0020))
                    throw new CtmUiException("CAPTURE_FAILED", "BitBlt", "BitBlt failed.", Marshal.GetLastWin32Error(), info);
                } finally { ReleaseDC(IntPtr.Zero, screen); }
              }
            } finally { graphics.ReleaseHdc(dc); }
          }

          Bitmap finalBmp = bitmap;
          bool ownsClipped = false;
          if (useWindowCapture && crop) {
            finalBmp = bitmap.Clone(selection, PixelFormat.Format24bppRgb);
            ownsClipped = true;
          }
          try {
            int outW, outH; double sf;
            SaveBitmap(finalBmp, outputPath, format, quality, maxWidth, out outW, out outH, out sf);
            res.captureWidth = finalBmp.Width;
            res.captureHeight = finalBmp.Height;
            res.imageWidth = outW;
            res.imageHeight = outH;
            res.scaleFactor = Math.Round(sf, 6);
            res.left = captureBounds.Left + (useWindowCapture ? selection.Left : 0);
            res.top = captureBounds.Top + (useWindowCapture ? selection.Top : 0);
            res.method = useWindowCapture ? "PrintWindow" : "BitBlt";
          } finally {
            if (ownsClipped) finalBmp.Dispose();
          }
        }
      } else {
        res.captureWidth = useWindowCapture ? selection.Width : captureBounds.Width;
        res.captureHeight = useWindowCapture ? selection.Height : captureBounds.Height;
        res.left = captureBounds.Left + (useWindowCapture ? selection.Left : 0);
        res.top = captureBounds.Top + (useWindowCapture ? selection.Top : 0);
      }

      return res;
    } finally {
      if (prevDpi != IntPtr.Zero) SetThreadDpiAwarenessContext(prevDpi);
    }
  }
}
`;
