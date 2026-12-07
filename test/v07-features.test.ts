import assert from "node:assert/strict";
import test from "node:test";
import { loadConfig } from "../src/config.js";
import { ManagedProcessStore } from "../src/managed-processes.js";
import { assertHotkeyAllowed, inspectUi, validateUiAct, validateUiInspect } from "../src/ui-tools.js";
import { webFetch, webStatus } from "../src/web.js";
import { resolveBrowserExecutable } from "../src/web-browser.js";

test("exec.read waits for untilText and returns early when matched", async () => {
  const store = new ManagedProcessStore();
  const started = store.start({
    command: process.execPath,
    args: ["-e", "setTimeout(() => console.log('SERVER_READY port=9999'), 120); setTimeout(() => process.exit(0), 600);"],
    cwd: process.cwd(),
    timeoutMs: 5_000,
    maxOutputBytes: 10_000,
  });

  try {
    const snap = await store.read(started.id, { waitMs: 3_000, untilText: "SERVER_READY port=9999" });
    assert.equal(snap.matchedText, true);
    assert.match(snap.stdout, /SERVER_READY port=9999/);
    assert.equal((await store.read(started.id, { untilPattern: "SERVER_READY" })).matchedPattern, true);
    assert.equal((await store.read(started.id, { waitMs: 0, untilText: "port=99.9" })).matchedText, false);
    assert.ok((snap.waitedMs ?? 0) < 2_500);
  } finally {
    store.stop(started.id);
  }
});

test("exec.read validates waitMs and rejects obsolete regex syntax", async () => {
  const store = new ManagedProcessStore();
  const started = store.start({
    command: process.execPath,
    args: ["-e", "setTimeout(() => {}, 500);"],
    cwd: process.cwd(),
    timeoutMs: 5_000,
    maxOutputBytes: 10_000,
  });
  try {
    await assert.rejects(() => store.read(started.id, { waitMs: 31_000 }), /waitMs/);
    await assert.rejects(() => store.read(started.id, { untilText: "a", untilPattern: "b" }), /untilText alone/);
    await assert.rejects(() => store.read(started.id, { untilPattern: "[unclosed" }), /no longer accepts regular expressions/);
  } finally {
    store.stop(started.id);
  }
});

test("browser mode fails closed without an isolation provider even when enabled", async () => {
  const cfg = {
    ...loadConfig({}),
    webToolsEnabled: true,
    webBrowserEnabled: true,
    webBrowserPath: "/must-not-look-up-browser",
    webTimeoutMs: 5_000,
  };
  assert.deepEqual(webStatus(cfg).fetchPolicy.renderModes, ["static"]);
  for (const url of ["https://example.com", "http://127.0.0.1/", "http://no-dns-required.invalid/"]) {
    await assert.rejects(
      () => webFetch(cfg, url, "text", { render: "browser" }),
      /no verified network isolation backend/i,
    );
  }
});

test("resolveBrowserExecutable finds a local Chromium/Edge binary on Windows", { skip: process.platform !== "win32" }, () => {
  const exe = resolveBrowserExecutable();
  assert.match(exe, /(msedge|chrome)\.exe$/i);
});

test("ui_inspect defaults keep screenshot on with compact jpeg@1280 and lossless png native", () => {
  const desktopDefault = validateUiInspect({ mode: "desktop" });
  assert.equal(desktopDefault.includeScreenshot, true);
  assert.equal(desktopDefault.format, "jpeg");
  assert.equal(desktopDefault.maxWidth, 1280);
  assert.equal(desktopDefault.includeTree, true);

  const pngDefault = validateUiInspect({ mode: "window", windowHandle: 123, format: "png" });
  assert.equal(pngDefault.includeScreenshot, true);
  assert.equal(pngDefault.format, "png");
  assert.equal(pngDefault.maxWidth, 0);

  const windowsDefault = validateUiInspect({ mode: "windows" });
  assert.equal(windowsDefault.includeScreenshot, false);
  assert.equal(windowsDefault.includeTree, false);
});

test("ui_act blocks dangerous OS hotkeys and enforces window lock", () => {
  for (const blocked of [
    ["Alt", "F4"],
    ["win", "r"],
    ["CTRL", "alt", "delete"],
    ["Alt", "Tab"],
  ]) {
    assert.throws(() => assertHotkeyAllowed(blocked), { code: "BLOCKED_HOTKEY" });
  }
  assert.doesNotThrow(() => assertHotkeyAllowed(["ctrl", "s"]));
  assert.doesNotThrow(() => assertHotkeyAllowed(["enter"]));

  assert.throws(
    () => validateUiAct({ actions: [{ type: "click", x: 10, y: 10 }] }),
    { code: "INVALID_REQUEST" },
  );
  assert.doesNotThrow(() =>
    validateUiAct({
      windowHandle: 12345,
      actions: [
        { type: "click", name: "OK", controlType: "Button" },
        { type: "type", text: "hello" },
        { type: "hotkey", keys: ["enter"] },
      ],
    }),
  );
});

test("Windows live ui_inspect lists windows and captures resized JPEG", { skip: process.platform !== "win32" || process.env.CTM_TEST_LIVE_DESKTOP !== "1" }, async () => {
  const list = await inspectUi({ mode: "windows" });
  assert.equal(list.includeScreenshot, false);
  assert.ok(Array.isArray(list.windows));

  const shot = await inspectUi({ mode: "desktop", includeTree: false, format: "jpeg", maxWidth: 1280 });
  assert.equal(shot.includeScreenshot, true);
  assert.equal(shot.mimeType, "image/jpeg");
  assert.ok(shot.imageData && shot.imageData.length > 100);
  assert.ok((shot.imageWidth ?? 0) > 0 && (shot.imageWidth ?? 0) <= 1280);
});
