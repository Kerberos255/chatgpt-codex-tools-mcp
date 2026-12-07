import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { getUiAssembly } from "./ui-assembly-cache.js";
import { UI_POWERSHELL_RUNNER } from "./ui-native-act.js";

const execFileAsync = promisify(execFile);
const MAX_IMAGE_BYTES = 16 * 1024 * 1024;
const MAX_PIXELS = 50_000_000;
const MAX_ACTIONS = 20;
const MAX_TOTAL_WAIT_MS = 15_000;
const MAX_TYPE_CHARS = 4_000;

export type UiInspectMode = "desktop" | "monitor" | "window" | "region" | "windows";
export type UiImageFormat = "jpeg" | "png";
export type UiCoordSpace = "window" | "screen";

export interface UiWindowEntry {
  hwnd: number;
  title: string;
  pid: number;
  processName: string;
  left: number;
  top: number;
  width: number;
  height: number;
  minimized: boolean;
  foreground: boolean;
}

export interface UiNode {
  id: string;
  type: string;
  name?: string | null;
  automationId?: string | null;
  value?: string | null;
  enabled: boolean;
  focused: boolean;
  depth: number;
  rect?: number[] | null;
  rel?: number[] | null;
}

export interface UiInspectOptions {
  mode: UiInspectMode;
  monitor?: number;
  windowTitle?: string;
  windowHandle?: number;
  x?: number;
  y?: number;
  width?: number;
  height?: number;
  automationId?: string;
  elementName?: string;
  includeScreenshot?: boolean;
  format?: UiImageFormat;
  quality?: number;
  maxWidth?: number;
  includeTree?: boolean;
  treeDepth?: number;
  maxNodes?: number;
}

export interface UiInspectData {
  mode: UiInspectMode;
  dpiMode: "per-monitor-v2" | "system-aware";
  windowHandle?: number;
  windowTitle?: string;
  includeScreenshot: boolean;
  format?: UiImageFormat;
  method?: "PrintWindow" | "BitBlt";
  left: number;
  top: number;
  captureWidth: number;
  captureHeight: number;
  imageWidth?: number;
  imageHeight?: number;
  scaleFactor?: number;
  windows?: UiWindowEntry[];
  tree?: UiNode[];
  treeTruncated?: boolean;
}

export interface UiInspectResult extends UiInspectData {
  imageData?: string;
  mimeType?: "image/jpeg" | "image/png";
}

export type UiAction =
  | { type: "focus" }
  | { type: "wait"; ms: number }
  | {
      type: "click" | "double_click" | "right_click" | "move";
      x?: number;
      y?: number;
      coordSpace?: UiCoordSpace;
      imageWidth?: number;
      automationId?: string;
      name?: string;
      controlType?: string;
    }
  | {
      type: "drag";
      x?: number;
      y?: number;
      toX: number;
      toY: number;
      coordSpace?: UiCoordSpace;
      imageWidth?: number;
      automationId?: string;
      name?: string;
      controlType?: string;
    }
  | {
      type: "scroll";
      x?: number;
      y?: number;
      deltaY?: number;
      deltaX?: number;
      coordSpace?: UiCoordSpace;
      imageWidth?: number;
      automationId?: string;
      name?: string;
      controlType?: string;
    }
  | { type: "type"; text: string }
  | { type: "hotkey"; keys: string[] };

export interface UiActOptions {
  windowHandle?: number;
  windowTitle?: string;
  autoFocus?: boolean;
  actions: UiAction[];
  afterInspect?: boolean;
  includeScreenshot?: boolean;
  includeTree?: boolean;
  format?: UiImageFormat;
  quality?: number;
  maxWidth?: number;
  treeDepth?: number;
  maxNodes?: number;
}

export interface UiActStepResult {
  index: number;
  type: string;
  ok: boolean;
  x?: number;
  y?: number;
  resolvedControl?: string | null;
}

export interface UiActResult {
  windowHandle: number;
  windowTitle: string;
  dpiMode: "per-monitor-v2" | "system-aware";
  executedCount: number;
  steps: UiActStepResult[];
  afterInspect?: UiInspectData;
  imageData?: string;
  mimeType?: "image/jpeg" | "image/png";
}

export class UiToolError extends Error {
  constructor(public readonly code: string, message: string) {
    super(`[${code}] ${message}`);
    this.name = "UiToolError";
  }
}

const BLOCKED_HOTKEYS = new Set([
  "alt+f4",
  "alt+tab",
  "alt+escape",
  "ctrl+alt+delete",
  "ctrl+shift+escape",
  "win+r",
  "win+l",
  "win+x",
  "win+d",
  "win+tab",
]);

function normalizeKeyToken(key: string): string {
  const k = key.trim().toLowerCase();
  if (k === "control") return "ctrl";
  if (k === "menu") return "alt";
  if (k === "meta" || k === "lwin" || k === "rwin") return "win";
  if (k === "esc") return "escape";
  if (k === "del") return "delete";
  if (k === "return") return "enter";
  return k;
}

export function assertHotkeyAllowed(keys: string[]): void {
  if (!Array.isArray(keys) || keys.length === 0 || keys.length > 4) {
    throw new UiToolError("INVALID_REQUEST", "hotkey requires 1 to 4 keys.");
  }
  const normalized = keys.map(normalizeKeyToken);
  if (normalized.some(k => !k)) {
    throw new UiToolError("INVALID_REQUEST", "hotkey contains an empty key name.");
  }
  const mods = ["ctrl", "alt", "shift", "win"].filter(m => normalized.includes(m));
  const nonMods = normalized.filter(k => !["ctrl", "alt", "shift", "win"].includes(k));
  const signature = [...mods, ...nonMods].join("+");
  if (BLOCKED_HOTKEYS.has(signature)) {
    throw new UiToolError("BLOCKED_HOTKEY", `System shortcut '${signature}' is blocked for safety.`);
  }
}

export function validateUiInspect(options: UiInspectOptions): {
  crop: boolean;
  includeScreenshot: boolean;
  format: UiImageFormat;
  quality: number;
  maxWidth: number;
  includeTree: boolean;
  treeDepth: number;
  maxNodes: number;
} {
  if (!["desktop", "monitor", "window", "region", "windows"].includes(options.mode)) {
    throw new UiToolError("INVALID_REQUEST", "Unsupported ui_inspect mode.");
  }
  for (const key of ["x", "y", "width", "height", "monitor", "windowHandle", "quality", "maxWidth", "treeDepth", "maxNodes"] as const) {
    const val = options[key];
    if (val !== undefined && (!Number.isSafeInteger(val) || (key !== "windowHandle" && (val < -2147483648 || val > 2147483647)))) {
      throw new UiToolError("INVALID_REQUEST", `${key} must be an integer in range.`);
    }
  }
  if (options.monitor !== undefined && options.monitor < 0) {
    throw new UiToolError("INVALID_REQUEST", "monitor must be non-negative.");
  }
  if (options.windowHandle !== undefined && options.windowHandle <= 0) {
    throw new UiToolError("INVALID_REQUEST", "windowHandle must be positive.");
  }
  if (options.windowTitle !== undefined && (!options.windowTitle.trim() || options.windowTitle.length > 2048)) {
    throw new UiToolError("INVALID_REQUEST", "windowTitle must be non-empty and at most 2048 characters.");
  }

  const crop = [options.x, options.y, options.width, options.height].some(v => v !== undefined);
  if (options.mode === "window" && !options.windowHandle && !options.windowTitle) {
    throw new UiToolError("INVALID_REQUEST", "windowTitle or windowHandle is required for window mode.");
  }
  if (options.mode === "region" && [options.x, options.y, options.width, options.height].some(v => v === undefined)) {
    throw new UiToolError("INVALID_REQUEST", "x, y, width, and height are required for region mode.");
  }
  if (crop && options.mode !== "region" && options.mode !== "window") {
    throw new UiToolError("INVALID_REQUEST", "Crop coordinates are supported only for window and region modes.");
  }
  if (crop && (options.width === undefined || options.height === undefined)) {
    throw new UiToolError("INVALID_REQUEST", "Both width and height are required for a crop.");
  }
  if (options.mode === "window" && crop && ((options.x ?? 0) < 0 || (options.y ?? 0) < 0)) {
    throw new UiToolError("INVALID_REQUEST", "Window crop coordinates must be non-negative offsets from the window.");
  }
  if (
    (options.width !== undefined && (options.width <= 0 || options.width > 20000)) ||
    (options.height !== undefined && (options.height <= 0 || options.height > 20000)) ||
    (options.width !== undefined && options.height !== undefined && options.width * options.height > MAX_PIXELS)
  ) {
    throw new UiToolError("INVALID_REQUEST", "Capture dimensions must be positive and at most 50 million pixels.");
  }
  if ((options.automationId || options.elementName) && options.mode !== "window") {
    throw new UiToolError("INVALID_REQUEST", "automationId/elementName crop is supported only in window mode.");
  }

  const format: UiImageFormat = options.format ?? "jpeg";
  if (format !== "jpeg" && format !== "png") {
    throw new UiToolError("INVALID_REQUEST", "format must be jpeg or png.");
  }
  const quality = options.quality ?? 82;
  if (quality < 30 || quality > 100) {
    throw new UiToolError("INVALID_REQUEST", "quality must be between 30 and 100.");
  }
  // Default maxWidth=1280 for jpeg to save context; 0 (native physical pixels) for png lossless reviews.
  const maxWidth = options.maxWidth !== undefined ? options.maxWidth : (format === "jpeg" ? 1280 : 0);
  if (maxWidth < 0 || maxWidth > 20000) {
    throw new UiToolError("INVALID_REQUEST", "maxWidth must be between 0 and 20000.");
  }
  const treeDepth = options.treeDepth ?? 4;
  if (treeDepth < 1 || treeDepth > 8) {
    throw new UiToolError("INVALID_REQUEST", "treeDepth must be between 1 and 8.");
  }
  const maxNodes = options.maxNodes ?? 150;
  if (maxNodes < 1 || maxNodes > 400) {
    throw new UiToolError("INVALID_REQUEST", "maxNodes must be between 1 and 400.");
  }

  return {
    crop: options.mode === "window" && crop,
    includeScreenshot: options.includeScreenshot ?? (options.mode !== "windows"),
    format,
    quality,
    maxWidth,
    includeTree: options.includeTree ?? (options.mode !== "windows"),
    treeDepth,
    maxNodes,
  };
}

export function validateUiAct(options: UiActOptions): void {
  if (!options.windowHandle && !options.windowTitle?.trim()) {
    throw new UiToolError("INVALID_REQUEST", "ui_act requires windowHandle or windowTitle to lock onto a target window.");
  }
  if (options.windowHandle !== undefined && (!Number.isSafeInteger(options.windowHandle) || options.windowHandle <= 0)) {
    throw new UiToolError("INVALID_REQUEST", "windowHandle must be a positive integer.");
  }
  if (!Array.isArray(options.actions) || options.actions.length === 0) {
    throw new UiToolError("INVALID_REQUEST", "actions must contain at least 1 action.");
  }
  if (options.actions.length > MAX_ACTIONS) {
    throw new UiToolError("INVALID_REQUEST", `actions supports at most ${MAX_ACTIONS} actions per batch.`);
  }

  let totalWaitMs = 0;
  for (const [idx, act] of options.actions.entries()) {
    if (act.type === "wait") {
      if (!Number.isInteger(act.ms) || act.ms < 1 || act.ms > 5000) {
        throw new UiToolError("INVALID_REQUEST", `actions[${idx}].ms must be an integer between 1 and 5000.`);
      }
      totalWaitMs += act.ms;
      if (totalWaitMs > MAX_TOTAL_WAIT_MS) {
        throw new UiToolError("INVALID_REQUEST", `Total wait time across actions cannot exceed ${MAX_TOTAL_WAIT_MS}ms.`);
      }
    } else if (act.type === "type") {
      if (typeof act.text !== "string" || act.text.length === 0 || act.text.length > MAX_TYPE_CHARS) {
        throw new UiToolError("INVALID_REQUEST", `actions[${idx}].text must be 1..${MAX_TYPE_CHARS} characters.`);
      }
    } else if (act.type === "hotkey") {
      assertHotkeyAllowed(act.keys);
    } else if (act.type === "click" || act.type === "double_click" || act.type === "right_click" || act.type === "move") {
      const hasCoords = act.x !== undefined && act.y !== undefined;
      const hasControl = Boolean(act.automationId?.trim() || act.name?.trim());
      if (!hasCoords && !hasControl) {
        throw new UiToolError("INVALID_REQUEST", `actions[${idx}] (${act.type}) requires x/y or automationId/name.`);
      }
    } else if (act.type === "drag") {
      const hasStart = (act.x !== undefined && act.y !== undefined) || Boolean(act.automationId?.trim() || act.name?.trim());
      if (!hasStart || act.toX === undefined || act.toY === undefined) {
        throw new UiToolError("INVALID_REQUEST", `actions[${idx}] (drag) requires start target and toX/toY.`);
      }
    } else if (act.type === "scroll") {
      if (!act.deltaY && !act.deltaX) {
        throw new UiToolError("INVALID_REQUEST", `actions[${idx}] (scroll) requires non-zero deltaY or deltaX.`);
      }
    }
  }
}

export function validateImageBuffer(image: Buffer, format: UiImageFormat, expectedWidth: number, expectedHeight: number): void {
  if (image.byteLength === 0 || image.byteLength > MAX_IMAGE_BYTES) {
    throw new UiToolError("CAPTURE_TOO_LARGE", "Captured image is empty or exceeds 16 MiB.");
  }
  if (format === "png") {
    if (
      image.byteLength < 33 ||
      !image.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])) ||
      image.toString("ascii", 12, 16) !== "IHDR" ||
      image.readUInt32BE(16) !== expectedWidth ||
      image.readUInt32BE(20) !== expectedHeight
    ) {
      throw new UiToolError("INVALID_CAPTURE_RESULT", "PNG dimensions do not match capture metadata.");
    }
    return;
  }
  if (image.byteLength < 4 || image[0] !== 0xff || image[1] !== 0xd8) {
    throw new UiToolError("INVALID_CAPTURE_RESULT", "Captured image is not a valid JPEG.");
  }
}

async function runNativeUi(payload: Record<string, unknown>, timeoutMs: number): Promise<any> {
  if (process.platform !== "win32") {
    throw new UiToolError("UNSUPPORTED_PLATFORM", "Windows UI tools are currently supported on Windows only.");
  }
  const trustedAssembly = await getUiAssembly();
  const tempDir = await mkdtemp(join(tmpdir(), "ctm-ui-"));
  const reqPath = join(tempDir, "request.json");
  const scriptPath = join(tempDir, "run.ps1");
  const imageExt = payload.format === "png" ? "png" : "jpg";
  const imagePath = join(tempDir, `${randomUUID()}.${imageExt}`);
  const fullPayload = { ...payload, outputPath: imagePath };

  try {
    await writeFile(reqPath, JSON.stringify(fullPayload), { flag: "wx", mode: 0o600 });
    await writeFile(scriptPath, UI_POWERSHELL_RUNNER, { flag: "wx", mode: 0o600 });
    let stdout: string;
    try {
      ({ stdout } = await execFileAsync(
        "powershell.exe",
        ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", scriptPath],
        {
          env: {
            ...process.env,
            CTM_UI_ASSEMBLY: trustedAssembly ?? "",
            CTM_UI_REQUEST: reqPath,
          },
          timeout: timeoutMs,
          maxBuffer: 8 * 1024 * 1024,
          windowsHide: true,
        },
      ));
    } catch (error) {
      const value = error as { code?: unknown; killed?: unknown };
      if (value?.code === "ENOENT") throw new UiToolError("CAPTURE_RUNTIME_MISSING", "Windows PowerShell could not be started.");
      if (value?.killed || value?.code === "ETIMEDOUT") throw new UiToolError("UI_TIMEOUT", "Windows UI operation timed out.");
      throw new UiToolError("UI_PROCESS_FAILED", "Windows UI process failed before returning a result.");
    }

    let parsed: any;
    try {
      parsed = JSON.parse(stdout.trim());
    } catch {
      throw new UiToolError("INVALID_UI_RESULT", "Windows UI engine returned non-JSON output.");
    }
    if (parsed?.ok !== true) {
      const err = parsed?.error;
      const code = typeof err?.code === "string" && err.code ? err.code : "UI_OPERATION_FAILED";
      const message = typeof err?.message === "string" && err.message ? err.message : "Windows UI operation failed.";
      const stage = typeof err?.stage === "string" ? ` (stage=${err.stage})` : "";
      const win32Error = typeof err?.win32Error === "number" && Number.isInteger(err.win32Error) && err.win32Error > 0
        ? ` (win32Error=${err.win32Error})`
        : "";
      throw new UiToolError(code, `${message}${stage}${win32Error}`);
    }

    const data = parsed.data;
    const inspectData: UiInspectData | undefined = payload.op === "inspect" ? data : data?.afterInspect;
    let imageData: string | undefined;
    let mimeType: "image/jpeg" | "image/png" | undefined;
    if (inspectData?.includeScreenshot) {
      const fmt: UiImageFormat = inspectData.format === "png" ? "png" : "jpeg";
      const bytes = await readFile(imagePath);
      validateImageBuffer(bytes, fmt, inspectData.imageWidth ?? inspectData.captureWidth, inspectData.imageHeight ?? inspectData.captureHeight);
      imageData = bytes.toString("base64");
      mimeType = fmt === "png" ? "image/png" : "image/jpeg";
    }
    return { data, imageData, mimeType };
  } finally {
    await rm(tempDir, { force: true, recursive: true }).catch(() => undefined);
  }
}

function normalizeInspectData(raw: any): UiInspectData {
  const out: UiInspectData = {
    mode: raw.mode,
    dpiMode: raw.dpiMode,
    includeScreenshot: Boolean(raw.includeScreenshot),
    left: raw.left,
    top: raw.top,
    captureWidth: raw.captureWidth,
    captureHeight: raw.captureHeight,
  };
  if (typeof raw.windowHandle === "number" && raw.windowHandle > 0) out.windowHandle = raw.windowHandle;
  if (typeof raw.windowTitle === "string" && raw.windowTitle.length > 0) out.windowTitle = raw.windowTitle;
  if (raw.format === "jpeg" || raw.format === "png") out.format = raw.format;
  if (raw.method === "PrintWindow" || raw.method === "BitBlt") out.method = raw.method;
  if (typeof raw.imageWidth === "number" && raw.imageWidth > 0) out.imageWidth = raw.imageWidth;
  if (typeof raw.imageHeight === "number" && raw.imageHeight > 0) out.imageHeight = raw.imageHeight;
  if (typeof raw.scaleFactor === "number" && raw.scaleFactor > 0) out.scaleFactor = raw.scaleFactor;
  if (Array.isArray(raw.windows)) out.windows = raw.windows;
  if (Array.isArray(raw.tree)) out.tree = raw.tree;
  if (typeof raw.treeTruncated === "boolean" && Array.isArray(raw.tree)) out.treeTruncated = raw.treeTruncated;
  return out;
}

function normalizeActData(raw: any): UiActResult {
  const pointerTypes = new Set(["click", "double_click", "right_click", "move", "drag", "scroll"]);
  const steps: UiActStepResult[] = Array.isArray(raw.steps)
    ? raw.steps.map((s: any) => {
        const step: UiActStepResult = {
          index: s.index,
          type: s.type,
          ok: Boolean(s.ok),
        };
        if (pointerTypes.has(s.type)) {
          step.x = s.x;
          step.y = s.y;
        }
        if (typeof s.resolvedControl === "string" && s.resolvedControl.length > 0) {
          step.resolvedControl = s.resolvedControl;
        }
        return step;
      })
    : [];
  const out: UiActResult = {
    windowHandle: raw.windowHandle,
    windowTitle: typeof raw.windowTitle === "string" ? raw.windowTitle : "",
    dpiMode: raw.dpiMode,
    executedCount: raw.executedCount,
    steps,
  };
  if (raw.afterInspect && typeof raw.afterInspect === "object") {
    out.afterInspect = normalizeInspectData(raw.afterInspect);
  }
  return out;
}

export async function inspectUi(options: UiInspectOptions): Promise<UiInspectResult> {
  const normalized = validateUiInspect(options);
  const { data, imageData, mimeType } = await runNativeUi(
    {
      op: "inspect",
      mode: options.mode,
      monitor: options.monitor ?? 0,
      windowHandle: options.windowHandle ?? 0,
      windowTitle: options.windowTitle ?? "",
      crop: normalized.crop,
      x: options.x ?? 0,
      y: options.y ?? 0,
      width: options.width ?? 0,
      height: options.height ?? 0,
      automationId: options.automationId ?? "",
      elementName: options.elementName ?? "",
      includeScreenshot: normalized.includeScreenshot,
      format: normalized.format,
      quality: normalized.quality,
      maxWidth: normalized.maxWidth,
      includeTree: normalized.includeTree,
      treeDepth: normalized.treeDepth,
      maxNodes: normalized.maxNodes,
    },
    25_000,
  );
  return {
    ...normalizeInspectData(data),
    imageData,
    mimeType,
  };
}

export async function actUi(options: UiActOptions): Promise<UiActResult> {
  validateUiAct(options);
  const format: UiImageFormat = options.format ?? "jpeg";
  const quality = options.quality ?? 82;
  const maxWidth = options.maxWidth !== undefined ? options.maxWidth : (format === "jpeg" ? 1280 : 0);
  const { data, imageData, mimeType } = await runNativeUi(
    {
      op: "act",
      windowHandle: options.windowHandle ?? 0,
      windowTitle: options.windowTitle ?? "",
      autoFocus: options.autoFocus ?? true,
      actions: options.actions,
      afterInspect: options.afterInspect ?? true,
      includeScreenshot: options.includeScreenshot ?? true,
      includeTree: options.includeTree ?? true,
      format,
      quality,
      maxWidth,
      treeDepth: options.treeDepth ?? 4,
      maxNodes: options.maxNodes ?? 120,
    },
    35_000,
  );
  return {
    ...normalizeActData(data),
    imageData,
    mimeType,
  };
}

export function formatInspectSummary(data: UiInspectData): string {
  const lines: string[] = [];
  lines.push(
    `ui_inspect (${data.mode}) dpi=${data.dpiMode}` +
    (data.windowHandle ? ` hwnd=${data.windowHandle}` : "") +
    (data.windowTitle ? ` title="${data.windowTitle}"` : ""),
  );
  if (data.includeScreenshot) {
    lines.push(
      `image: ${data.imageWidth}x${data.imageHeight} ${data.format}` +
      (data.scaleFactor && data.scaleFactor !== 1 ? ` (captured ${data.captureWidth}x${data.captureHeight}, scale=${data.scaleFactor})` : ` (native 1:1)`) +
      ` origin=(${data.left},${data.top}) method=${data.method}`,
    );
  } else {
    lines.push(`bounds: ${data.captureWidth}x${data.captureHeight} origin=(${data.left},${data.top}) screenshot=off`);
  }

  if (data.windows && data.windows.length > 0) {
    lines.push(`windows (${data.windows.length}):`);
    for (const win of data.windows.slice(0, 25)) {
      const flags = [win.foreground ? "FG" : "", win.minimized ? "MIN" : ""].filter(Boolean).join(",");
      lines.push(`  hwnd=${win.hwnd}${flags ? ` [${flags}]` : ""} (${win.processName}) "${win.title}" ${win.width}x${win.height}@(${win.left},${win.top})`);
    }
  }

  if (data.tree && data.tree.length > 0) {
    lines.push(`uia_tree (${data.tree.length} nodes${data.treeTruncated ? ", truncated" : ""}):`);
    for (const node of data.tree) {
      const indent = "  ".repeat(Math.min(node.depth, 6));
      const parts = [`${indent}[${node.type}]`];
      if (node.name) parts.push(`"${node.name}"`);
      if (node.automationId) parts.push(`#${node.automationId}`);
      if (node.value) parts.push(`val="${node.value}"`);
      if (node.rel && node.rel.length === 4) parts.push(`rel=(${node.rel.join(",")})`);
      if (node.focused) parts.push("[focused]");
      if (!node.enabled) parts.push("[disabled]");
      lines.push(parts.join(" "));
    }
  }

  return lines.join("\n");
}
