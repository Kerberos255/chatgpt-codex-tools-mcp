// Windows native window-locked batch UI actions (partial CtmUiEngine, C# 5).
import { NATIVE_UI_INSPECT_SOURCE } from "./ui-native-inspect.js";

export const NATIVE_UI_ACT_SOURCE = String.raw`
public sealed class CtmUiActStepResult {
  public int index;
  public string type;
  public bool ok;
  public int x;
  public int y;
  public string resolvedControl;
}

public sealed class CtmUiActResult {
  public long windowHandle;
  public string windowTitle;
  public string dpiMode;
  public int executedCount;
  public List<CtmUiActStepResult> steps;
  public CtmUiInspectResult afterInspect;
}

public static partial class CtmUiEngine {
  [StructLayout(LayoutKind.Sequential)] struct INPUT { public uint type; public InputUnion u; }
  [StructLayout(LayoutKind.Explicit)] struct InputUnion {
    [FieldOffset(0)] public MOUSEINPUT mi;
    [FieldOffset(0)] public KEYBDINPUT ki;
    [FieldOffset(0)] public HARDWAREINPUT hi;
  }
  [StructLayout(LayoutKind.Sequential)] struct MOUSEINPUT {
    public int dx, dy; public uint mouseData, dwFlags, time; public IntPtr dwExtraInfo;
  }
  [StructLayout(LayoutKind.Sequential)] struct KEYBDINPUT {
    public ushort wVk, wScan; public uint dwFlags, time; public IntPtr dwExtraInfo;
  }
  [StructLayout(LayoutKind.Sequential)] struct HARDWAREINPUT {
    public uint uMsg; public ushort wParamL, wParamH;
  }

  [StructLayout(LayoutKind.Sequential)] struct CtmActPoint { public int X, Y; }
  [DllImport("user32.dll", SetLastError = true)] static extern bool SetCursorPos(int x, int y);
  [DllImport("user32.dll", SetLastError = true)] static extern bool GetCursorPos(out CtmActPoint point);
  [DllImport("user32.dll")] static extern IntPtr WindowFromPoint(CtmActPoint point);
  [DllImport("user32.dll")] static extern IntPtr GetAncestor(IntPtr hwnd, uint flags);

  static void RequireForeground(IntPtr hwnd) {
    if (GetForegroundWindow() != hwnd)
      throw new CtmUiException("WINDOW_NOT_FOREGROUND", "input_guard", "Target lost focus; no further input was sent.", 0, null);
  }

  static void RequireVisiblePoint(IntPtr hwnd, int x, int y) {
    var hit = WindowFromPoint(new CtmActPoint { X = x, Y = y });
    if (hit == IntPtr.Zero || (hit != hwnd && GetAncestor(hit, 2) != hwnd))
      throw new CtmUiException("WINDOW_POINT_OCCLUDED", "input_guard", "Target point is not exposed; no further input was sent.", 0, null);
  }

  static void RequirePointerTarget(IntPtr hwnd, int x, int y) {
    RequireForeground(hwnd);
    CtmActPoint cursor;
    if (!GetCursorPos(out cursor) || cursor.X != x || cursor.Y != y)
      throw new CtmUiException("POINTER_MOVED", "input_guard", "Pointer moved before the action; no further input was sent.", 0, null);
    RequireVisiblePoint(hwnd, x, y);
  }
  [DllImport("user32.dll", SetLastError = true)] static extern uint SendInput(uint nInputs, INPUT[] pInputs, int cbSize);

  const uint INPUT_MOUSE = 0;
  const uint INPUT_KEYBOARD = 1;
  const uint MOUSEEVENTF_LEFTDOWN = 0x0002;
  const uint MOUSEEVENTF_LEFTUP = 0x0004;
  const uint MOUSEEVENTF_RIGHTDOWN = 0x0008;
  const uint MOUSEEVENTF_RIGHTUP = 0x0010;
  const uint MOUSEEVENTF_WHEEL = 0x0800;
  const uint MOUSEEVENTF_HWHEEL = 0x1000;
  const uint KEYEVENTF_EXTENDEDKEY = 0x0001;
  const uint KEYEVENTF_KEYUP = 0x0002;
  const uint KEYEVENTF_UNICODE = 0x0004;

  static void MoveMousePhysical(IntPtr hwnd, int x, int y) {
    RequireVisiblePoint(hwnd, x, y);
    RequireForeground(hwnd);
    if (!SetCursorPos(x, y))
      throw new CtmUiException("INPUT_FAILED", "SetCursorPos", "Cursor movement failed.", Marshal.GetLastWin32Error(), null);
  }

  static void MouseButton(uint downFlag, uint upFlag) {
    var inputs = new INPUT[] {
      new INPUT { type = INPUT_MOUSE, u = new InputUnion { mi = new MOUSEINPUT { dwFlags = downFlag } } },
      new INPUT { type = INPUT_MOUSE, u = new InputUnion { mi = new MOUSEINPUT { dwFlags = upFlag } } }
    };
    if (SendInput(2, inputs, Marshal.SizeOf(typeof(INPUT))) != 2)
      throw new CtmUiException("INPUT_FAILED", "SendInput", "Mouse input failed.", Marshal.GetLastWin32Error(), null);
  }

  static void MouseWheel(int delta, bool horizontal) {
    var inputs = new INPUT[] {
      new INPUT {
        type = INPUT_MOUSE,
        u = new InputUnion { mi = new MOUSEINPUT { mouseData = unchecked((uint)delta), dwFlags = horizontal ? MOUSEEVENTF_HWHEEL : MOUSEEVENTF_WHEEL } }
      }
    };
    if (SendInput(1, inputs, Marshal.SizeOf(typeof(INPUT))) != 1)
      throw new CtmUiException("INPUT_FAILED", "SendInput", "Mouse wheel input failed.", Marshal.GetLastWin32Error(), null);
  }

  static void TypeUnicode(string text) {
    if (String.IsNullOrEmpty(text)) return;
    var list = new List<INPUT>(text.Length * 2);
    for (int i = 0; i < text.Length; i++) {
      ushort ch = text[i];
      list.Add(new INPUT { type = INPUT_KEYBOARD, u = new InputUnion { ki = new KEYBDINPUT { wVk = 0, wScan = ch, dwFlags = KEYEVENTF_UNICODE } } });
      list.Add(new INPUT { type = INPUT_KEYBOARD, u = new InputUnion { ki = new KEYBDINPUT { wVk = 0, wScan = ch, dwFlags = KEYEVENTF_UNICODE | KEYEVENTF_KEYUP } } });
    }
    var arr = list.ToArray();
    if (SendInput((uint)arr.Length, arr, Marshal.SizeOf(typeof(INPUT))) != (uint)arr.Length)
      throw new CtmUiException("INPUT_FAILED", "SendInput", "Keyboard text input failed.", Marshal.GetLastWin32Error(), null);
  }

  static ushort ParseKeyVk(string key, out bool extended) {
    extended = false;
    string k = (key ?? "").Trim().ToLowerInvariant();
    if (k.Length == 1) {
      char c = k[0];
      if (c >= 'a' && c <= 'z') return (ushort)(0x41 + (c - 'a'));
      if (c >= '0' && c <= '9') return (ushort)(0x30 + (c - '0'));
    }
    switch (k) {
      case "ctrl": case "control": return 0x11;
      case "alt": case "menu": return 0x12;
      case "shift": return 0x10;
      case "win": case "meta": case "lwin": extended = true; return 0x5B;
      case "enter": case "return": return 0x0D;
      case "tab": return 0x09;
      case "esc": case "escape": return 0x1B;
      case "space": return 0x20;
      case "backspace": case "back": return 0x08;
      case "delete": case "del": extended = true; return 0x2E;
      case "insert": case "ins": extended = true; return 0x2D;
      case "home": extended = true; return 0x24;
      case "end": extended = true; return 0x23;
      case "pageup": case "pgup": extended = true; return 0x21;
      case "pagedown": case "pgdn": extended = true; return 0x22;
      case "left": extended = true; return 0x25;
      case "up": extended = true; return 0x26;
      case "right": extended = true; return 0x27;
      case "down": extended = true; return 0x28;
      case "f1": return 0x70; case "f2": return 0x71; case "f3": return 0x72; case "f4": return 0x73;
      case "f5": return 0x74; case "f6": return 0x75; case "f7": return 0x76; case "f8": return 0x77;
      case "f9": return 0x78; case "f10": return 0x79; case "f11": return 0x7A; case "f12": return 0x7B;
      default:
        throw new CtmUiException("INVALID_REQUEST", "hotkey", "Unsupported key name: " + key, 0, null);
    }
  }

  static void SendHotkey(List<string> keys) {
    if (keys == null || keys.Count == 0 || keys.Count > 4)
      throw new CtmUiException("INVALID_REQUEST", "hotkey", "hotkey requires 1 to 4 keys.", 0, null);
    var vks = new List<ushort>();
    var exts = new List<bool>();
    for (int i = 0; i < keys.Count; i++) {
      bool ext; vks.Add(ParseKeyVk(keys[i], out ext)); exts.Add(ext);
    }
    var pressed = new List<int>();
    try {
      for (int i = 0; i < vks.Count; i++) {
        uint flags = exts[i] ? KEYEVENTF_EXTENDEDKEY : 0u;
        var inp = new INPUT[] { new INPUT { type = INPUT_KEYBOARD, u = new InputUnion { ki = new KEYBDINPUT { wVk = vks[i], dwFlags = flags } } } };
        SendInput(1, inp, Marshal.SizeOf(typeof(INPUT)));
        pressed.Add(i);
      }
      Thread.Sleep(25);
    } finally {
      for (int i = pressed.Count - 1; i >= 0; i--) {
        int idx = pressed[i];
        uint flags = KEYEVENTF_KEYUP | (exts[idx] ? KEYEVENTF_EXTENDEDKEY : 0u);
        var inp = new INPUT[] { new INPUT { type = INPUT_KEYBOARD, u = new InputUnion { ki = new KEYBDINPUT { wVk = vks[idx], dwFlags = flags } } } };
        SendInput(1, inp, Marshal.SizeOf(typeof(INPUT)));
      }
    }
  }

  static void ResolvePoint(IntPtr hwnd, Rectangle winRect, Dictionary<string, object> step, out int sx, out int sy, out string resolvedControl) {
    resolvedControl = null;
    string autoId = StrField(step, "automationId", "");
    string name = StrField(step, "name", "");
    string ctrlType = StrField(step, "controlType", "");
    if (!String.IsNullOrEmpty(autoId) || !String.IsNullOrEmpty(name)) {
      Rectangle cr;
      if (!TryFindControlRect(hwnd, autoId, name, ctrlType, out cr, out resolvedControl))
        throw new CtmUiException("CONTROL_NOT_FOUND", "uia", "No matching UI control found in locked window.", 0, null);
      sx = cr.Left + cr.Width / 2;
      sy = cr.Top + cr.Height / 2;
    } else {
      if (!step.ContainsKey("x") || !step.ContainsKey("y"))
        throw new CtmUiException("INVALID_REQUEST", "coords", "Pointer action requires x/y or automationId/name.", 0, null);
      int rx = IntField(step, "x", 0);
      int ry = IntField(step, "y", 0);
      string space = StrField(step, "coordSpace", "window");
      int imgW = IntField(step, "imageWidth", 0);
      if (space == "window") {
        if (imgW > 0 && imgW != winRect.Width) {
          double scale = (double)winRect.Width / (double)imgW;
          rx = (int)Math.Round(rx * scale);
          ry = (int)Math.Round(ry * scale);
        }
        sx = winRect.Left + rx;
        sy = winRect.Top + ry;
      } else {
        sx = rx;
        sy = ry;
      }
    }
    if (sx < winRect.Left || sx >= winRect.Right || sy < winRect.Top || sy >= winRect.Bottom)
      throw new CtmUiException("OUT_OF_WINDOW_BOUNDS", "bounds", "Resolved target point (" + sx + "," + sy + ") is outside the locked window.", 0, null);
  }

  static CtmUiActResult RunAct(Dictionary<string, object> req) {
    // Each native request runs in its own process. Do not allow its input to interleave with another batch.
    using (var mutex = new Mutex(false, @"Local\CTM.NativeUi.Input")) {
      bool held = false;
      try {
        try { held = mutex.WaitOne(0); } catch (AbandonedMutexException) { held = true; }
        if (!held) throw new CtmUiException("UI_INPUT_BUSY", "input_guard", "Another UI action batch is running.", 0, null);
        return RunLockedAct(req);
      } finally {
        if (held) mutex.ReleaseMutex();
      }
    }
  }

  static CtmUiActResult RunLockedAct(Dictionary<string, object> req) {
    string dpiMode;
    IntPtr prevDpi = EnableDpi(out dpiMode);
    try {
      var info = DesktopInfo(); CheckDesktop(info);
      long handle = LongField(req, "windowHandle", 0);
      string title = StrField(req, "windowTitle", "");
      bool autoFocus = BoolField(req, "autoFocus", true);
      var rawActions = req["actions"] as System.Collections.IList;
      if (rawActions == null || rawActions.Count == 0)
        throw new CtmUiException("INVALID_REQUEST", "actions", "actions must be a non-empty array.", 0, info);

      IntPtr hwnd = FindWindow(handle, title, info, false);
      if (autoFocus) {
        SetForegroundWindow(hwnd);
        Thread.Sleep(60);
      }

      var steps = new List<CtmUiActStepResult>();
      for (int i = 0; i < rawActions.Count; i++) {
        var step = rawActions[i] as Dictionary<string, object>;
        if (step == null) throw new CtmUiException("INVALID_REQUEST", "actions", "Action item must be an object.", 0, info);
        if (!IsWindow(hwnd) || !IsWindowVisible(hwnd) || IsIconic(hwnd))
          throw new CtmUiException("WINDOW_UNAVAILABLE", "window", "Locked window closed or became unavailable mid-batch.", 0, info);
        RECT wr;
        if (!GetWindowRect(hwnd, out wr))
          throw new CtmUiException("CAPTURE_FAILED", "GetWindowRect", "GetWindowRect failed.", Marshal.GetLastWin32Error(), info);
        var winRect = Rectangle.FromLTRB(wr.Left, wr.Top, wr.Right, wr.Bottom);

        string type = StrField(step, "type", "");
        var stepRes = new CtmUiActStepResult { index = i, type = type, ok = true };

        if (type == "focus") {
          if (IsIconic(hwnd)) ShowWindow(hwnd, 9);
          SetForegroundWindow(hwnd);
          Thread.Sleep(80);
          RequireForeground(hwnd);
        } else if (type == "wait") {
          int ms = Math.Max(1, Math.Min(5000, IntField(step, "ms", 100)));
          Thread.Sleep(ms);
        } else if (type == "click" || type == "double_click" || type == "right_click" || type == "move") {
          int sx, sy; string ctrl;
          ResolvePoint(hwnd, winRect, step, out sx, out sy, out ctrl);
          stepRes.x = sx; stepRes.y = sy; stepRes.resolvedControl = ctrl;
          MoveMousePhysical(hwnd, sx, sy);
          Thread.Sleep(20);
          RequirePointerTarget(hwnd, sx, sy);
          if (type == "click") MouseButton(MOUSEEVENTF_LEFTDOWN, MOUSEEVENTF_LEFTUP);
          else if (type == "double_click") {
            MouseButton(MOUSEEVENTF_LEFTDOWN, MOUSEEVENTF_LEFTUP);
            Thread.Sleep(45);
            RequirePointerTarget(hwnd, sx, sy);
            MouseButton(MOUSEEVENTF_LEFTDOWN, MOUSEEVENTF_LEFTUP);
          } else if (type == "right_click") MouseButton(MOUSEEVENTF_RIGHTDOWN, MOUSEEVENTF_RIGHTUP);
        } else if (type == "drag") {
          int sx, sy; string ctrl;
          ResolvePoint(hwnd, winRect, step, out sx, out sy, out ctrl);
          var endStep = new Dictionary<string, object> {
            { "x", IntField(step, "toX", 0) },
            { "y", IntField(step, "toY", 0) },
            { "coordSpace", StrField(step, "coordSpace", "window") },
            { "imageWidth", IntField(step, "imageWidth", 0) }
          };
          int ex, ey; string unusedCtrl;
          ResolvePoint(hwnd, winRect, endStep, out ex, out ey, out unusedCtrl);
          stepRes.x = ex; stepRes.y = ey; stepRes.resolvedControl = ctrl;
          RequireVisiblePoint(hwnd, ex, ey);
          MoveMousePhysical(hwnd, sx, sy);
          Thread.Sleep(20);
          RequirePointerTarget(hwnd, sx, sy);
          if (SendInput(1, new INPUT[] { new INPUT { type = INPUT_MOUSE, u = new InputUnion { mi = new MOUSEINPUT { dwFlags = MOUSEEVENTF_LEFTDOWN } } } }, Marshal.SizeOf(typeof(INPUT))) != 1)
            throw new CtmUiException("INPUT_FAILED", "SendInput", "Mouse drag start failed.", Marshal.GetLastWin32Error(), null);
          try {
            int segs = 10;
            for (int s = 1; s <= segs; s++) {
              int mx = sx + (ex - sx) * s / segs;
              int my = sy + (ey - sy) * s / segs;
              MoveMousePhysical(hwnd, mx, my);
              Thread.Sleep(15);
            }
          } finally {
            SendInput(1, new INPUT[] { new INPUT { type = INPUT_MOUSE, u = new InputUnion { mi = new MOUSEINPUT { dwFlags = MOUSEEVENTF_LEFTUP } } } }, Marshal.SizeOf(typeof(INPUT)));
          }
        } else if (type == "scroll") {
          int sx, sy; string ctrl = null;
          if ((step.ContainsKey("x") && step.ContainsKey("y")) || !String.IsNullOrEmpty(StrField(step, "automationId", "")) || !String.IsNullOrEmpty(StrField(step, "name", ""))) {
            ResolvePoint(hwnd, winRect, step, out sx, out sy, out ctrl);
          } else {
            sx = winRect.Left + winRect.Width / 2;
            sy = winRect.Top + winRect.Height / 2;
          }
          stepRes.x = sx; stepRes.y = sy; stepRes.resolvedControl = ctrl;
          MoveMousePhysical(hwnd, sx, sy);
          Thread.Sleep(15);
          RequirePointerTarget(hwnd, sx, sy);
          int dy = IntField(step, "deltaY", 0);
          int dx = IntField(step, "deltaX", 0);
          if (dy != 0) MouseWheel(dy, false);
          if (dx != 0) {
            RequirePointerTarget(hwnd, sx, sy);
            MouseWheel(dx, true);
          }
        } else if (type == "type") {
          RequireForeground(hwnd);
          TypeUnicode(StrField(step, "text", ""));
        } else if (type == "hotkey") {
          var rawKeys = step["keys"] as System.Collections.IList;
          var keys = new List<string>();
          if (rawKeys != null) { foreach (var k in rawKeys) keys.Add(Convert.ToString(k)); }
          RequireForeground(hwnd);
          SendHotkey(keys);
        } else {
          throw new CtmUiException("INVALID_REQUEST", "actions", "Unsupported action type: " + type, 0, info);
        }
        steps.Add(stepRes);
        Thread.Sleep(25);
      }

      var result = new CtmUiActResult {
        windowHandle = hwnd.ToInt64(),
        windowTitle = Title(hwnd),
        dpiMode = dpiMode,
        executedCount = steps.Count,
        steps = steps
      };

      if (BoolField(req, "afterInspect", true)) {
        Thread.Sleep(80);
        var inspectReq = new Dictionary<string, object> {
          { "op", "inspect" },
          { "mode", "window" },
          { "windowHandle", hwnd.ToInt64() },
          { "includeScreenshot", BoolField(req, "includeScreenshot", true) },
          { "includeTree", BoolField(req, "includeTree", true) },
          { "format", StrField(req, "format", "jpeg") },
          { "quality", IntField(req, "quality", 82) },
          { "maxWidth", IntField(req, "maxWidth", 1280) },
          { "treeDepth", IntField(req, "treeDepth", 4) },
          { "maxNodes", IntField(req, "maxNodes", 120) },
          { "outputPath", StrField(req, "outputPath", "") }
        };
        result.afterInspect = RunInspect(inspectReq);
      }

      return result;
    } finally {
      if (prevDpi != IntPtr.Zero) SetThreadDpiAwarenessContext(prevDpi);
    }
  }
}
`;

export const NATIVE_UI_FULL_SOURCE = NATIVE_UI_INSPECT_SOURCE + "\n" + NATIVE_UI_ACT_SOURCE;

export const UI_POWERSHELL_RUNNER = String.raw`
$ErrorActionPreference = "Stop"
$ProgressPreference = "SilentlyContinue"
[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)
try {
  Add-Type -AssemblyName System.Windows.Forms,System.Drawing,System.Web.Extensions,UIAutomationClient,UIAutomationTypes,WindowsBase
  if ($env:CTM_UI_ASSEMBLY) {
    Add-Type -Path $env:CTM_UI_ASSEMBLY
  } else {
    Add-Type -ReferencedAssemblies System.Drawing,System.Windows.Forms,System.Web.Extensions,UIAutomationClient,UIAutomationTypes,WindowsBase -TypeDefinition @'
` + NATIVE_UI_FULL_SOURCE + String.raw`
'@
  }
  $req = [System.IO.File]::ReadAllText($env:CTM_UI_REQUEST, [System.Text.UTF8Encoding]::new($false))
  $out = [CtmUiEngine]::RunJson($req)
  [Console]::Out.Write($out)
} catch {
  $failure = $_.Exception
  while ($failure.InnerException) { $failure = $failure.InnerException }
  @{ok=$false;error=@{code="UI_INITIALIZATION_FAILED";stage="initialization";message=$failure.Message}} | ConvertTo-Json -Compress
}
`;
