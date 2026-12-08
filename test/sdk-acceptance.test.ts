import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";

async function withIsolatedMcp(
  config: NodeJS.ProcessEnv,
  exercise: (client: Client, root: string, url: string) => Promise<void>,
) {
  const root = mkdtempSync(join(tmpdir(), "ctm-sdk-smoke-"));
  const checkout = resolve(fileURLToPath(new URL("..", import.meta.url)));
  const socket = createServer();
  await new Promise<void>((res, rej) => { socket.once("error", rej); socket.listen(0, "127.0.0.1", res); });
  const address = socket.address();
  assert.ok(address && typeof address === "object");
  const port = address.port;
  await new Promise<void>(res => socket.close(() => res()));
  const url = "http://127.0.0.1:" + port;
  const server = spawn(process.execPath, ["--import", "tsx", join(checkout, "src", "server.ts")], {
    cwd: checkout, windowsHide: true,
    env: { ...process.env, CTM_CONFIG_PATH: join(root, "missing.json"), HOST: "127.0.0.1",
      PORT: String(port), CTM_ALLOWED_ROOTS: root, CTM_ACCESS_MODE: "full",
      CTM_HTTP_GUARD: "", CTM_HTTP_ALLOWED_HOSTS: "", CTM_HTTP_ALLOWED_ORIGINS: "",
      CTM_WEB_TOOLS: "0", CTM_SQLITE_TOOLS: "0", CTM_SQLITE_ALLOWED_DBS: "",
      CTM_UI_INSPECT: "0", CTM_UI_ACT: "0", ...config },
    stdio: ["ignore", "pipe", "pipe"],
  });
  server.stdout.resume();
  server.stderr.resume();
  let exited = false;
  server.once("exit", () => { exited = true; });
  const client = new Client({ name: "ctm-sdk-acceptance", version: "1.0.0" });
  try {
    let ready = false;
    for (let i = 0; i < 50 && !exited; i++) {
      try { if ((await fetch(url + "/healthz", { signal: AbortSignal.timeout(500) })).ok) { ready = true; break; } } catch {}
      await new Promise(res => setTimeout(res, 100));
    }
    assert.ok(ready, "isolated MCP server did not start");
    await client.connect(new StreamableHTTPClientTransport(new URL(url + "/mcp")));
    await exercise(client, root, url);
  } finally {
    await client.close().catch(() => {});
    if (!exited) { const done = new Promise<void>(res => server.once("exit", () => res())); server.kill(); await done; }
    rmSync(root, { recursive: true, force: true });
  }
}

test("strict SDK client accepts structured results for files, git, edit and exec", { timeout: 30000 }, async () => {
  await withIsolatedMcp({}, async (client, root, url) => {
    for (const method of ["GET", "POST", "DELETE"]) {
      const denied = await fetch(url + "/mcp", { method, headers: { Origin: "null" } });
      assert.equal(denied.status, 403);
      assert.deepEqual(await denied.json(), { error: "HTTP Origin is not allowed." });
    }
    writeFileSync(join(root, "demo.txt"), "hello");
    assert.equal(spawnSync("git", ["init", "--quiet"], { cwd: root, windowsHide: true }).status, 0);
    assert.equal((await client.listTools()).tools.length, 6);
    async function call(name: string, args: Record<string, unknown>): Promise<Record<string, unknown>> {
      const response = await client.callTool({ name, arguments: args });
      assert.ok(!response.isError, "tool failed: " + name);
      return response.structuredContent ?? {};
    }
    const opened = await call("open_workspace", { path: root });
    const workspaceId = opened.workspaceId;
    assert.ok(workspaceId);
    assert.match(String((await call("files", { action: "read", workspaceId, path: "demo.txt" })).result), /hello/);
    writeFileSync(join(root, "paged.txt"), "一\r\n二\r\n三");
    const firstPage = await call("files", { action: "read", workspaceId, path: "paged.txt", maxLines: 2 });
    assert.equal(firstPage.result, "一\r\n二\r\n");
    assert.equal(firstPage.nextStartLine, 3);
    const lastPage = await call("files", { action: "read", workspaceId, path: "paged.txt", startLine: firstPage.nextStartLine });
    assert.equal(lastPage.result, "三");
    assert.equal(lastPage.truncated, false);
    const secondFromEnd = await call("files", { action: "read", workspaceId, path: "paged.txt", startLine: -2, maxLines: 1 });
    assert.equal(secondFromEnd.result, "二\r\n");
    assert.equal(secondFromEnd.startLine, -2);
    assert.equal(secondFromEnd.nextStartLine, -1);
    const tail = await call("files", { action: "read", workspaceId, path: "paged.txt", startLine: secondFromEnd.nextStartLine });
    assert.equal(tail.result, "三");
    assert.equal(tail.truncated, false);
    const bad = await client.callTool({ name: "files", arguments: { action: "read", workspaceId, path: "paged.txt", startLine: 0 } });
    assert.equal(bad.isError, true);
    assert.match(String((await call("git", { action: "status", workspaceId })).stdout), /demo.txt/);
    const run = await call("exec", { action: "run", command: "node", args: ["--version"], workspaceId });
    assert.equal(run.exitCode, 0);
    assert.equal(run.outputLimitReached, false);
    const job = await call("exec", { action: "start", workspaceId, command: "node",
      args: ["-e", "setTimeout(() => console.error(\"[READY]\"), 120); setTimeout(() => {}, 5000)"] });
    const processId = job.process_id;
    assert.ok(processId);
    try {
      const legacy = await client.callTool({ name: "exec", arguments: { action: "read", processId, untilPattern: "[READY]" } });
      assert.equal(legacy.isError, true);
      assert.match(JSON.stringify(legacy.content), /untilPattern/);
      const hit = await call("exec", { action: "read", processId, untilText: "[READY]" });
      assert.equal(hit.matchedText, true);
      assert.match(String(hit.stderr), /\[READY\]/);
      assert.equal(hit.matchedPattern, undefined);
      assert.equal((await call("exec", { action: "read", processId, untilText: "[ready]", waitMs: 0 })).matchedText, false);
    } finally {
      await call("exec", { action: "stop", processId });
    }
    const preview = await call("edit", { action: "preview", workspaceId,
      changes: [{ type: "overwrite", path: "demo.txt", newText: "updated" }] });
    assert.ok(preview.action_id);
    assert.equal(readFileSync(join(root, "demo.txt"), "utf8"), "hello");
    await call("edit", { action: "confirm", actionId: preview.action_id });
    assert.equal(readFileSync(join(root, "demo.txt"), "utf8"), "updated");
  });
});

test("MCP discovery reflects configured availability and safe annotations", { timeout: 30000 }, async () => {
  const cases: Array<[NodeJS.ProcessEnv, string[]]> = [
    [{ CTM_SQLITE_TOOLS: "1" }, []],
    [{ CTM_WEB_TOOLS: "1", CTM_SQLITE_TOOLS: "1", CTM_SQLITE_ALLOWED_DBS: "allowed.sqlite",
        CTM_UI_INSPECT: "1", CTM_UI_ACT: "1", CTM_ACCESS_MODE: "review" },
      ["web", ...(sqliteAvailable() ? ["sqlite"] : []), ...(process.platform === "win32" ? ["ui_inspect"] : [])]],
    [{ CTM_UI_INSPECT: "1", CTM_UI_ACT: "1" },
      process.platform === "win32" ? ["ui_inspect", "ui_act"] : []],
  ];
  const base = ["local_status", "open_workspace", "files", "git", "edit", "exec"];
  for (const [env, optional] of cases) {
    await withIsolatedMcp(env, async (client) => {
      const { tools } = await client.listTools();
      const names = tools.map(tool => tool.name);
      assert.deepEqual(names.toSorted(), [...base, ...optional].toSorted());
      const status = await client.callTool({ name: "local_status", arguments: {} });
      const groups = status.structuredContent?.toolGroups as Array<{ tools: string[] }>;
      assert.deepEqual(groups.flatMap(group => group.tools).toSorted(), names.toSorted());
      for (const tool of tools) {
        if (tool.annotations?.readOnlyHint) assert.equal(tool.annotations.destructiveHint, false, tool.name);
      }
      assert.equal(tools.some(tool => tool.name === "screenshot"), false);
      if (optional.includes("ui_act")) {
        const schema = JSON.stringify(tools.find(tool => tool.name === "ui_act")?.inputSchema.properties?.actions);
        assert.match(schema, /"enum":\["click","double_click","right_click","move"\]/);
        assert.equal((schema.match(/"automationId":/g) ?? []).length, 3);
        for (const [step, reason] of [
          [{ type: "drag", x: 10, y: 10, toX: 20 }, /toY/],
          [{ type: "scroll", x: 10, y: 10 }, /deltaY or deltaX/],
          ...["click", "double_click", "right_click", "move"].map(type => [{ type, x: 10 }, /requires x\/y or automationId\/name/i] as const),
        ] as const) {
          const result = await client.callTool({ name: "ui_act", arguments: {
            windowHandle: 1, autoFocus: false, afterInspect: false, actions: [step],
          } });
          assert.equal(result.isError, true);
          assert.match(JSON.stringify(result.content), reason);
        }
      }
      if (optional.includes("ui_inspect")) {
        const inspect = tools.find(tool => tool.name === "ui_inspect");
        assert.equal(inspect?.annotations?.readOnlyHint, false);
        assert.ok(inspect?.inputSchema.properties?.savePath);
      }
      const exec = tools.find(tool => tool.name === "exec");
      assert.ok(exec?.inputSchema.properties?.untilText);
      assert.equal(exec.inputSchema.properties.untilPattern, undefined);
      assert.equal(exec.inputSchema.additionalProperties, false);
      assert.ok(exec.outputSchema?.properties?.matchedText);
      assert.equal(exec.outputSchema?.properties?.matchedPattern, undefined);
      if (!optional.includes("web")) {
        const unavailable = await client.callTool({ name: "web", arguments: { action: "search", query: "demo" } });
        assert.equal(unavailable.isError, true);
      }
    });
  }
});

function sqliteAvailable(): boolean {
  try { return Boolean(process.getBuiltinModule?.("node:sqlite")); } catch { return false; }
}
