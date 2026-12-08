import { test } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import { loadConfig } from "../src/config.js";
import { WorkspaceRegistry } from "../src/workspaces.js";

const run = promisify(execFile);
const init = resolve("scripts/init-tailscale-oauth.mjs");

test("OAuth storage stays reserved despite a custom deny configuration", async () => {
  const root = await mkdtemp(join(tmpdir(), "ctm-auth-boundary-"));
  try {
    const current = join(root, "CodexMcpAuth", "tailscale");
    const legacy = join(root, "tunnel", "tailscale");
    const ordinary = join(root, "test.txt");
    await writeFile(ordinary, "normal");
    const paths = new WorkspaceRegistry({...loadConfig({}), allowedRoots: [root], denyGlobs: []});
    const ws = await paths.open(root);
    for (const dir of [current, legacy]) {
      await mkdir(dir, {recursive: true});
      await writeFile(join(dir, "oauth-state.json"), "synthetic");
      await assert.rejects(paths.open(dir), /OAuth runtime storage/);
      await assert.rejects(paths.resolveSafe(ws.id, join(dir, "oauth-state.json")), /OAuth runtime storage/);
    }
    await assert.rejects(paths.resolveSafe(ws.id, ".tailscale-owner-token"), /OAuth runtime storage/);
    assert.equal((await paths.resolveSafe(ws.id, "test.txt")).absolutePath, ordinary);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("fresh OAuth initialization and legacy migration preserve project-independent private state", async () => {
  const root = await mkdtemp(join(tmpdir(), "ctm-auth-files-"));
  const socket = createServer();
  try {
    await new Promise<void>((done, fail) => socket.once("error", fail).listen(0, "127.0.0.1", done));
    const address = socket.address();
    assert.ok(address && typeof address !== "string");
    const home = join(root, "profile");
    const installed = join(root, "old");
    const legacy = join(installed, "tunnel", "tailscale");
    const parent = process.platform === "win32" ? home : join(home, ".local", "state");
    const current = join(parent, "CodexMcpAuth", "tailscale");
    const env = { ...process.env, HOME: home, LOCALAPPDATA: home, CTM_TAILSCALE_GATEWAY_PORT: String(address.port) };
    const call = (args: string[] = []) => run(process.execPath, [init, ...args], { env, timeout: 22_000 });
    const oldPass = join(legacy, "owner-password.txt");
    const oldState = join(legacy, "oauth-state.json");
    await mkdir(legacy, {recursive:true});
    const fixture = "only a synthetic old owner password for validation";
    const fakeState = '{"clients":{},"accessTokens":{},"refreshTokens":{}}\n';
    await writeFile(oldPass, fixture);
    await writeFile(oldState, fakeState);
    await assert.rejects(call(["--migrate-from", installed]), /Stop the old OAuth gateway/);
    assert.equal(await readFile(oldPass, "utf8"), fixture);
    await new Promise<void>(done => socket.close(() => done()));

    const freshHome = join(root, "fresh");
    const freshParent = process.platform === "win32" ? freshHome : join(freshHome, ".local", "state");
    const freshPath = join(freshParent, "CodexMcpAuth", "tailscale", "owner-password.txt");
    await run(process.execPath, [init], {env:{...env, HOME:freshHome, LOCALAPPDATA:freshHome},timeout:22_000});
    const initial = await readFile(freshPath, "utf8");
    assert.match(initial, /^[\w-]{43}\n$/);
    await run(process.execPath, [init], {env:{...env, HOME:freshHome, LOCALAPPDATA:freshHome},timeout:22_000});
    assert.equal(await readFile(freshPath, "utf8"), initial);

    await call(["--migrate-from", installed]);
    assert.equal(await readFile(join(current,"owner-password.txt"),"utf8"), fixture);
    assert.equal(await readFile(join(current,"oauth-state.json"),"utf8"), fakeState);
    await assert.rejects(readFile(oldPass), {code:"ENOENT"});
    await assert.rejects(readFile(oldState), {code:"ENOENT"});
    await call();
    assert.equal(await readFile(join(current,"oauth-state.json"),"utf8"), fakeState);

    await writeFile(oldPass, "different synthetic record");
    await writeFile(oldState, fakeState);
    await assert.rejects(call(["--migrate-from", installed]), /nothing was overwritten/);
    assert.equal(await readFile(oldPass,"utf8"), "different synthetic record");
    assert.equal(await readFile(join(current,"owner-password.txt"),"utf8"), fixture);
  } finally {
    if(socket.listening) await new Promise<void>(done => socket.close(() => done()));
    await rm(root, {recursive:true, force:true});
  }
});
