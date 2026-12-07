import assert from "node:assert/strict";
import { request } from "node:http";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import express from "express";
import { loadConfig } from "../src/config.js";
import { createHttpGuard } from "../src/http-guard.js";

test("Host checks default on, the legacy switch only disables Host checks, and invalid settings fail closed", () => {
  const root = mkdtempSync(join(tmpdir(), "ctm-http-guard-"));
  try {
    const path = join(root, "config.json");
    writeFileSync(path, JSON.stringify({ mcp: { port: 47999, httpGuardEnabled: false,
      httpAllowedHosts: ["localhost:47999"], httpAllowedOrigins: ["https://example.com"] } }));
    const expected = { checkHost: false, allowedHosts: ["localhost:47999"], allowedOrigins: ["https://example.com"] };
    assert.deepEqual(loadConfig({ CTM_CONFIG_PATH: path }).httpGuard, expected);
    assert.deepEqual(loadConfig({ CTM_CONFIG_PATH: path, CTM_HTTP_GUARD: "0" }).httpGuard, expected);
    for (const flag of ["1", "invalid", " "]) {
      assert.deepEqual(loadConfig({ CTM_CONFIG_PATH: path, CTM_HTTP_GUARD: flag }).httpGuard, { ...expected, checkHost: true });
    }
    const fallback = loadConfig({ CTM_CONFIG_PATH: join(root, "absent.json"), PORT: "47998" });
    assert.deepEqual(fallback.httpGuard, {
      checkHost: true, allowedHosts: ["127.0.0.1:47998", "localhost:47998", "[::1]:47998"], allowedOrigins: [],
    });
    assert.equal(fallback.webToolsEnabled, false);
    assert.equal(fallback.sqliteToolsEnabled, false);
    assert.ok(loadConfig({ CTM_CONFIG_PATH: join(root, "absent.json"), PORT: "80" }).httpGuard.allowedHosts.includes("[::1]"));
    assert.throws(() => createHttpGuard({ checkHost: true, allowedHosts: ["*"], allowedOrigins: [] }), /explicit host/);
    assert.throws(() => createHttpGuard({ checkHost: true, allowedHosts: [], allowedOrigins: [] }), /at least one/);
    assert.throws(() => createHttpGuard({ checkHost: false, allowedHosts: [], allowedOrigins: ["https://example.com/path"] }), /explicit HTTP/);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("HTTP guard handles single, missing, and duplicate headers before parsing the body", async () => {
  const app = express();
  const basePolicy = { allowedHosts: ["127.0.0.1:3333", "localhost:3333"], allowedOrigins: ["https://example.com"] };
  app.use("/mcp", createHttpGuard({ ...basePolicy, checkHost: true }));
  app.use("/host-disabled/mcp", createHttpGuard({ ...basePolicy, checkHost: false }));
  app.use(express.json());
  app.all(["/mcp", "/host-disabled/mcp", "/healthz"], (_req, res) => res.json({ ok: true }));
  app.use((_error: unknown, _req: express.Request, res: express.Response, _next: express.NextFunction) => { res.status(400).end(); });
  const server = app.listen(0, "127.0.0.1");
  await new Promise<void>((resolve, reject) => { server.once("listening", resolve); server.once("error", reject); });
  try {
    const address = server.address();
    assert.ok(address && typeof address === "object");
    async function call(headers: string[], body = "{}", path = "/mcp", method = "POST") {
      return new Promise<number>((resolve, reject) => {
        const req = request({ hostname: "127.0.0.1", port: address.port, path, method, setHost: false,
          headers: [...headers, "Content-Type", "application/json", "Content-Length", String(Buffer.byteLength(body))],
        }, res => { res.resume(); res.on("end", () => resolve(res.statusCode ?? 0)); });
        req.on("error", reject);
        req.end(body);
      });
    }
    const loopback = ["Host", "127.0.0.1:3333"];
    const external = ["Host", "example.test:3333"];
    const trusted = ["Origin", "https://example.com"];
    assert.equal(await call(loopback), 200);
    assert.equal(await call(["Host", "LOCALHOST:3333", ...trusted]), 200);
    assert.equal(await call(external, "{"), 403);
    assert.equal(await call([...external, "X-Forwarded-Host", loopback[1]], "{}", "/mcp", "GET"), 403);
    assert.equal(await call([...loopback, ...loopback], "{"), 403);
    for (const suffix of [
      ["Origin", "https://untrusted.example"], ["Origin", "null"], ["Origin", ""],
      [...trusted, "oRiGiN", trusted[1]], ["Origin", "https://example.com/path"],
    ]) {
      assert.equal(await call([...loopback, ...suffix], "{"), 403);
      assert.equal(await call([...external, ...suffix], "{", "/host-disabled/mcp"), 403);
    }
    assert.equal(await call(external, "{}", "/host-disabled/mcp"), 200);
    assert.equal(await call([...external, ...trusted], "{}", "/host-disabled/mcp"), 200);
    assert.equal(await call(loopback, "{"), 400);
    assert.equal(await call(external, "{}", "/healthz", "GET"), 200);
  } finally { await new Promise<void>(resolve => server.close(() => resolve())); }
});
