import type { ChildProcess } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Config } from "./config.js";
import { formatFetchedBody, type FetchFormat } from "./html-text.js";
import { killTree } from "./process-tree.js";
import { validatePublicUrl } from "./public-fetch-policy.js";
import type { FetchResult } from "./web.js";

export type BrowserWaitUntil = "load" | "domcontentloaded" | "networkidle";

interface IsolatedBrowserBackend {
  launch(executable: string, args: string[]): Promise<ChildProcess>;
}

function browserIsolationBackend(): IsolatedBrowserBackend | null {
  // Do not fall back to an ordinary host process, even when browserEnabled is true.
  // An actual provider must enforce egress independently of Chromium and CDP.
  return null;
}

export function isBrowserRenderingAvailable(): boolean {
  return browserIsolationBackend() !== null;
}

interface CdpMessage {
  id?: number;
  method?: string;
  params?: Record<string, unknown>;
  sessionId?: string;
  result?: Record<string, unknown>;
  error?: { code?: number; message?: string };
}

class CdpClient {
  private nextId = 1;
  private readonly pending = new Map<number, { resolve: (value: Record<string, unknown>) => void; reject: (err: Error) => void }>();
  private readonly listeners = new Map<string, Set<(params: Record<string, unknown>, sessionId?: string) => void>>();
  private closed = false;

  private constructor(private readonly ws: WebSocket) {
    ws.addEventListener("message", event => {
      let msg: CdpMessage;
      try {
        msg = JSON.parse(String(event.data)) as CdpMessage;
      } catch {
        return;
      }
      if (typeof msg.id === "number") {
        const waiter = this.pending.get(msg.id);
        if (!waiter) return;
        this.pending.delete(msg.id);
        if (msg.error) waiter.reject(new Error(msg.error.message || `CDP error ${msg.error.code ?? ""}`));
        else waiter.resolve(msg.result ?? {});
        return;
      }
      if (msg.method) {
        const handlers = this.listeners.get(msg.method);
        if (handlers) {
          for (const handler of [...handlers]) handler(msg.params ?? {}, msg.sessionId);
        }
      }
    });
    ws.addEventListener("close", () => this.rejectAll(new Error("Browser DevTools connection closed.")));
    ws.addEventListener("error", () => this.rejectAll(new Error("Browser DevTools connection failed.")));
  }

  static connect(wsUrl: string, timeoutMs: number): Promise<CdpClient> {
    if (typeof WebSocket !== "function") {
      return Promise.reject(new Error("Node.js WebSocket support (Node 22+) is required for web render=browser."));
    }
    return new Promise<CdpClient>((resolve, reject) => {
      const ws = new WebSocket(wsUrl);
      const timer = setTimeout(() => {
        try { ws.close(); } catch { /* ignore */ }
        reject(new Error("Timed out connecting to headless browser DevTools."));
      }, timeoutMs);
      ws.addEventListener("open", () => {
        clearTimeout(timer);
        resolve(new CdpClient(ws));
      }, { once: true });
      ws.addEventListener("error", () => {
        clearTimeout(timer);
        reject(new Error("Failed to connect to headless browser DevTools."));
      }, { once: true });
    });
  }

  on(method: string, handler: (params: Record<string, unknown>, sessionId?: string) => void): () => void {
    let set = this.listeners.get(method);
    if (!set) {
      set = new Set();
      this.listeners.set(method, set);
    }
    set.add(handler);
    return () => { set?.delete(handler); };
  }

  send(method: string, params: Record<string, unknown> = {}, sessionId?: string): Promise<Record<string, unknown>> {
    if (this.closed) return Promise.reject(new Error("Browser DevTools connection is closed."));
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      const payload: Record<string, unknown> = { id, method, params };
      if (sessionId) payload.sessionId = sessionId;
      try {
        this.ws.send(JSON.stringify(payload));
      } catch (error) {
        this.pending.delete(id);
        reject(error instanceof Error ? error : new Error(String(error)));
      }
    });
  }

  close(): void {
    this.closed = true;
    try { this.ws.close(); } catch { /* ignore */ }
    this.rejectAll(new Error("Browser DevTools connection closed."));
  }

  private rejectAll(error: Error): void {
    this.closed = true;
    for (const waiter of this.pending.values()) waiter.reject(error);
    this.pending.clear();
  }
}

export function resolveBrowserExecutable(configuredPath?: string): string {
  const explicit = configuredPath?.trim();
  if (explicit) {
    if (existsSync(explicit)) return explicit;
    throw new Error(`Configured web browser executable not found: ${explicit}`);
  }

  const candidates = process.platform === "win32"
    ? [
        join(process.env["ProgramFiles(x86)"] ?? "C:\\Program Files (x86)", "Microsoft", "Edge", "Application", "msedge.exe"),
        join(process.env.ProgramFiles ?? "C:\\Program Files", "Microsoft", "Edge", "Application", "msedge.exe"),
        join(process.env.ProgramFiles ?? "C:\\Program Files", "Google", "Chrome", "Application", "chrome.exe"),
        join(process.env["ProgramFiles(x86)"] ?? "C:\\Program Files (x86)", "Google", "Chrome", "Application", "chrome.exe"),
        join(process.env.LOCALAPPDATA ?? "", "Google", "Chrome", "Application", "chrome.exe"),
      ]
    : process.platform === "darwin"
      ? [
          "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
          "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
          "/Applications/Chromium.app/Contents/MacOS/Chromium",
        ]
      : [
          "/usr/bin/google-chrome",
          "/usr/bin/chromium",
          "/usr/bin/chromium-browser",
          "/usr/bin/microsoft-edge",
        ];

  for (const candidate of candidates) {
    if (candidate && existsSync(candidate)) return candidate;
  }
  throw new Error("No Chromium/Edge executable found for web render=browser. Set web.browserPath or CTM_WEB_BROWSER_PATH.");
}

export async function webFetchBrowser(
  config: Config,
  inputUrl: string,
  format: FetchFormat = "raw",
  waitUntil: BrowserWaitUntil = "networkidle",
): Promise<FetchResult> {
  // Refuse before DNS, profile creation or launch when there is no isolation provider.
  const backend = browserIsolationBackend();
  if (!backend) throw new Error("Browser rendering is unavailable: no verified network isolation backend is configured. Use static mode.");
  await validatePublicUrl(inputUrl);

  const browserExe = resolveBrowserExecutable(config.webBrowserPath);
  const deadline = Date.now() + Math.max(config.webTimeoutMs, 5_000);
  const remainingMs = () => Math.max(250, deadline - Date.now());

  const userDataDir = await mkdtemp(join(tmpdir(), "ctm-web-browser-"));
  const args = [
    "--headless=new",
    "--disable-gpu",
    "--no-first-run",
    "--no-default-browser-check",
    "--disable-extensions",
    "--disable-background-networking",
    "--disable-sync",
    "--metrics-recording-only",
    "--mute-audio",
    "--hide-scrollbars",
    "--window-size=1280,800",
    "--remote-debugging-port=0",
    `--user-data-dir=${userDataDir}`,
  ];
  args.push("about:blank");

  let child: ChildProcess | null = null;
  let cdp: CdpClient | null = null;
  try {
    child = await backend.launch(browserExe, args);
    const wsUrl = await waitForDevToolsUrl(child, Math.min(8_000, remainingMs()));
    cdp = await CdpClient.connect(wsUrl, Math.min(5_000, remainingMs()));

    const target = await cdp.send("Target.createTarget", { url: "about:blank" });
    const targetId = String(target.targetId || "");
    if (!targetId) throw new Error("Headless browser failed to create a page target.");
    const attached = await cdp.send("Target.attachToTarget", { targetId, flatten: true });
    const sessionId = String(attached.sessionId || "");
    if (!sessionId) throw new Error("Headless browser failed to attach to page target.");

    await cdp.send("Page.enable", {}, sessionId);
    await cdp.send("Network.enable", {}, sessionId);
    await cdp.send("Fetch.enable", { patterns: [{ urlPattern: "*" }] }, sessionId);

    const validatedHosts = new Map<string, boolean>();
    let blockedDocumentError: string | null = null;
    let mainFrameId = "";
    let status = 200;
    let contentType = "text/html; charset=utf-8";
    let domContentLoaded = false;
    let loadFired = false;
    const inflight = new Set<string>();
    let idleCheckers: Array<() => void> = [];
    const notifyState = () => { for (const fn of [...idleCheckers]) fn(); };

    const checkRequestUrl = async (rawUrl: string, isDocument: boolean): Promise<{ ok: boolean; reason?: string }> => {
      if (rawUrl === "about:blank") return { ok: true };
      let parsed: URL;
      try {
        parsed = new URL(rawUrl);
      } catch {
        return { ok: false, reason: "Invalid URL." };
      }
      if (!isDocument && (parsed.protocol === "data:" || parsed.protocol === "blob:")) {
        return { ok: true };
      }
      if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
        return { ok: false, reason: "Only HTTP(S) URLs can be fetched." };
      }
      if (parsed.username || parsed.password) {
        return { ok: false, reason: "URL credentials are prohibited." };
      }
      const hostKey = parsed.hostname.toLowerCase();
      if (validatedHosts.has(hostKey)) {
        return validatedHosts.get(hostKey)
          ? { ok: true }
          : { ok: false, reason: "Cannot fetch private, reserved or local network addresses." };
      }
      try {
        await validatePublicUrl(rawUrl);
        validatedHosts.set(hostKey, true);
        return { ok: true };
      } catch (error) {
        validatedHosts.set(hostKey, false);
        return { ok: false, reason: error instanceof Error ? error.message : String(error) };
      }
    };

    cdp.on("Fetch.requestPaused", (params, sid) => {
      if (sid !== sessionId) return;
      const requestId = String(params.requestId || "");
      const request = (params.request as Record<string, unknown> | undefined) ?? {};
      const reqUrl = String(request.url || "");
      const resourceType = String(params.resourceType || "");
      const isDocument = resourceType === "Document";
      void checkRequestUrl(reqUrl, isDocument).then(verdict => {
        if (!cdp) return;
        if (verdict.ok) {
          void cdp.send("Fetch.continueRequest", { requestId }, sessionId).catch(() => undefined);
        } else {
          if (isDocument && !blockedDocumentError) {
            blockedDocumentError = verdict.reason || "Blocked navigation to non-public target.";
            notifyState();
          }
          void cdp.send("Fetch.failRequest", { requestId, errorReason: "AccessDenied" }, sessionId).catch(() => undefined);
        }
      });
    });

    cdp.on("Network.requestWillBeSent", (params, sid) => {
      if (sid !== sessionId) return;
      const reqId = String(params.requestId || "");
      if (reqId) inflight.add(reqId);
      notifyState();
    });

    cdp.on("Network.loadingFinished", (params, sid) => {
      if (sid !== sessionId) return;
      inflight.delete(String(params.requestId || ""));
      notifyState();
    });

    cdp.on("Network.loadingFailed", (params, sid) => {
      if (sid !== sessionId) return;
      inflight.delete(String(params.requestId || ""));
      notifyState();
    });

    cdp.on("Network.responseReceived", (params, sid) => {
      if (sid !== sessionId) return;
      const type = String(params.type || "");
      const frameId = String(params.frameId || "");
      const response = (params.response as Record<string, unknown> | undefined) ?? {};
      if (type === "Document" && (!mainFrameId || frameId === mainFrameId)) {
        if (typeof response.status === "number") status = response.status;
        const headers = (response.headers as Record<string, unknown> | undefined) ?? {};
        const ct = headers["content-type"] ?? headers["Content-Type"];
        if (typeof ct === "string" && ct) contentType = ct;
        else if (typeof response.mimeType === "string" && response.mimeType) contentType = response.mimeType;
      }
    });

    cdp.on("Page.domContentEventFired", (_params, sid) => {
      if (sid !== sessionId) return;
      domContentLoaded = true;
      notifyState();
    });

    cdp.on("Page.loadEventFired", (_params, sid) => {
      if (sid !== sessionId) return;
      loadFired = true;
      notifyState();
    });

    const nav = await cdp.send("Page.navigate", { url: inputUrl }, sessionId);
    if (typeof nav.frameId === "string") mainFrameId = nav.frameId;
    if (typeof nav.errorText === "string" && nav.errorText) {
      if (blockedDocumentError) throw new Error(blockedDocumentError);
      throw new Error(`Browser navigation failed: ${nav.errorText}`);
    }

    // Reserve 1.5s before deadline so DOM extraction can complete even if slow trackers stay open.
    const navBudgetMs = Math.max(500, remainingMs() - 1500);
    await waitForNavigation(
      waitUntil,
      navBudgetMs,
      () => ({
        blockedError: blockedDocumentError,
        domContentLoaded,
        loadFired,
        inflightCount: inflight.size,
      }),
      fn => {
        idleCheckers.push(fn);
        return () => { idleCheckers = idleCheckers.filter(item => item !== fn); };
      },
    );

    if (blockedDocumentError) throw new Error(blockedDocumentError);

    const evaluated = await withTimeout(
      cdp.send(
        "Runtime.evaluate",
        {
          expression: "JSON.stringify({ url: String(location.href || ''), title: String(document.title || ''), html: document.documentElement ? document.documentElement.outerHTML : '' })",
          returnByValue: true,
        },
        sessionId,
      ),
      Math.max(1_000, remainingMs()),
      "Timed out extracting rendered DOM.",
    );

    const rawJson = (evaluated.result as { value?: unknown } | undefined)?.value;
    if (typeof rawJson !== "string") throw new Error("Browser returned an unreadable DOM snapshot.");
    const parsed = JSON.parse(rawJson) as { url?: string; title?: string; html?: string };
    const finalUrl = parsed.url || inputUrl;
    await validatePublicUrl(finalUrl);

    const html = parsed.html || "";
    const capped = truncateByUtf8Bytes(html, config.webMaxBytes);
    const text = formatFetchedBody(capped.text, contentType, format);

    return {
      finalUrl,
      status,
      contentType,
      title: (parsed.title || "").replace(/\s+/g, " ").trim(),
      text,
      truncated: capped.truncated,
      renderMode: "browser",
    };
  } finally {
    cdp?.close();
    if (child) killTree(child);
    await rm(userDataDir, { recursive: true, force: true }).catch(() => undefined);
  }
}

function waitForDevToolsUrl(child: ChildProcess, timeoutMs: number): Promise<string> {
  return new Promise((resolve, reject) => {
    let buffer = "";
    let settled = false;
    const finish = (err: Error | null, url?: string) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      child.stderr?.off("data", onData);
      child.off("error", onError);
      child.off("exit", onExit);
      if (err) reject(err);
      else resolve(url!);
    };
    const onData = (chunk: Buffer) => {
      buffer += chunk.toString("utf8");
      const match = buffer.match(/DevTools listening on (ws:\/\/[^\s]+)/);
      if (match) finish(null, match[1]);
    };
    const onError = (err: Error) => finish(new Error(`Failed to launch headless browser: ${err.message}`));
    const onExit = (code: number | null) => finish(new Error(`Headless browser exited before DevTools became ready (code ${code ?? "null"}).`));
    const timer = setTimeout(() => finish(new Error("Timed out waiting for headless browser DevTools.")), timeoutMs);
    child.stderr?.on("data", onData);
    child.on("error", onError);
    child.on("exit", onExit);
  });
}

function waitForNavigation(
  waitUntil: BrowserWaitUntil,
  timeoutMs: number,
  getState: () => { blockedError: string | null; domContentLoaded: boolean; loadFired: boolean; inflightCount: number },
  subscribe: (fn: () => void) => () => void,
): Promise<void> {
  return new Promise((resolve, reject) => {
    let settled = false;
    let idleTimer: NodeJS.Timeout | null = null;
    const unsubscribe = subscribe(check);
    const hardTimer = setTimeout(() => {
      const state = getState();
      if (state.blockedError) done(new Error(state.blockedError));
      else if (state.domContentLoaded || state.loadFired) done();
      else done(new Error(`Browser fetch timed out waiting for ${waitUntil}.`));
    }, timeoutMs);

    function done(err?: Error) {
      if (settled) return;
      settled = true;
      clearTimeout(hardTimer);
      if (idleTimer) clearTimeout(idleTimer);
      unsubscribe();
      if (err) reject(err);
      else resolve();
    }

    function check() {
      const state = getState();
      if (state.blockedError) {
        done(new Error(state.blockedError));
        return;
      }
      if (waitUntil === "domcontentloaded") {
        if (state.domContentLoaded) done();
        return;
      }
      if (waitUntil === "load") {
        if (state.loadFired) done();
        return;
      }
      if (state.loadFired && state.inflightCount <= 1) {
        if (!idleTimer) {
          idleTimer = setTimeout(() => done(), 400);
        }
      } else if (idleTimer) {
        clearTimeout(idleTimer);
        idleTimer = null;
      }
    }

    check();
  });
}

function withTimeout<T>(promise: Promise<T>, timeoutMs: number, message: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(message)), timeoutMs);
    promise.then(
      value => { clearTimeout(timer); resolve(value); },
      err => { clearTimeout(timer); reject(err); },
    );
  });
}

function truncateByUtf8Bytes(input: string, maxBytes: number): { text: string; truncated: boolean } {
  const bytes = Buffer.from(input, "utf8");
  if (bytes.byteLength <= maxBytes) return { text: input, truncated: false };
  return {
    text: new TextDecoder("utf-8", { fatal: false }).decode(bytes.subarray(0, maxBytes)),
    truncated: true,
  };
}
