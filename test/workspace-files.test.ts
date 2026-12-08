import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { loadConfig } from "../src/config.js";
import { createGlobMatcher } from "../src/globs.js";
import { buildProjectTree, findFilesByGlob, readFileCapped, readFilePage, searchTextFilesFallback } from "../src/workspace-files.js";
import { sqliteChanges, sqliteConfirmChange } from "../src/sqlite-tools.js";
import { WorkspaceRegistry } from "../src/workspaces.js";

function fixture() {
  const root = mkdtempSync(join(tmpdir(), "ctm-file-tools-"));
  const external = mkdtempSync(join(tmpdir(), "ctm-outside-"));
  const config = loadConfig({ CTM_CONFIG_PATH: join(root, "absent.json"), CTM_ALLOWED_ROOTS: root,
    CTM_DENY_GLOBS: "**/restricted/**", CTM_MAX_READ_BYTES: "1024", CTM_MAX_OUTPUT_BYTES: "4096" });
  const put = (rel: string, body: string) => { const target = join(root, rel); mkdirSync(dirname(target), { recursive: true }); writeFileSync(target, body); };
  put("src/one.ts", "first\nneedle\nlast");
  put("src/two.TS", "NEEDLE");
  put("src/ignored.ts", "needle");
  put(".hidden.ts", "needle");
  put(".gitignore", "src/ignored.ts\n");
  put("node_modules/ignore.ts", "needle");
  put("src/dist/ignore.ts", "needle");
  put("src/restricted/excluded.ts", "needle");
  writeFileSync(join(external, "outside.ts"), "needle");
  symlinkSync(external, join(root, "outside-junction"), "junction");
  symlinkSync(join(root, "src"), join(root, "inside-junction"), "junction");
  return { root, external, config, put, clean: () => {
    rmSync(root, { recursive: true, force: true }); rmSync(external, { recursive: true, force: true });
  }};
}
const tsMatcher = createGlobMatcher("**/*.ts", { matchBasename: true });

test("streaming find preserves glob, hidden and ignored-file semantics and skips junctions", async () => {
  const f = fixture();
  try {
    const paths = await findFilesByGlob(f.config, f.root, f.root, tsMatcher, 100);
    assert.deepEqual([...paths].sort(), [".hidden.ts", "src/ignored.ts", "src/one.ts", "src/two.TS"].sort());
    assert.equal((await findFilesByGlob(f.config, f.root, f.root, tsMatcher, 1)).length, 1);
    const selected = await findFilesByGlob(f.config, f.root, join(f.root, "src", "one.ts"), tsMatcher, 10);
    assert.deepEqual(selected, ["src/one.ts"]);
    assert.deepEqual(await findFilesByGlob(f.config, f.root, join(f.root, "outside-junction"), tsMatcher, 10), []);
  } finally { f.clean(); }
});

test("validated internal aliases do not bypass canonical-path deny rules", async () => {
  const f = fixture();
  try {
    f.config.denyGlobs = ["src/one.ts"];
    const paths = await findFilesByGlob(f.config, f.root, join(f.root, "inside-junction"), tsMatcher, 100);
    assert.ok(paths.includes("inside-junction/two.TS"));
    assert.ok(!paths.includes("inside-junction/one.ts"));
    const tree = await buildProjectTree(f.config, f.root, join(f.root, "inside-junction"), 0, 2);
    assert.match(tree, /two\.TS/);
    assert.doesNotMatch(tree, /one\.ts/);
  } finally { f.clean(); }
});

test("fallback search respects includes, excludes, case sensitivity, and entry limits", async () => {
  const f = fixture();
  try {
    const result = await searchTextFilesFallback(f.config, f.root, f.root, "needle", true, 0, 100,
      createGlobMatcher("src/**/*.ts", { matchBasename: true }),
      createGlobMatcher("**/ignored.ts", { matchBasename: true }));
    assert.equal(result, "src/one.ts:2: needle");
    const insensitive = await searchTextFilesFallback(f.config, f.root, f.root, "needle", false, 0, 100, null, null);
    assert.match(insensitive, /src\/two\.TS:1: NEEDLE/);
    assert.doesNotMatch(insensitive, /outside-junction|inside-junction|restricted|node_modules|\/dist\//);
    const limited = await searchTextFilesFallback(f.config, f.root, f.root, "needle", false, 0, 1, null, null);
    assert.equal(limited.split("\n").length, 1);
  } finally { f.clean(); }
});

test("project tree retains directory pruning and depth conventions", async () => {
  const f = fixture();
  try {
    const tree = await buildProjectTree(f.config, f.root, f.root, 0, 2);
    assert.match(tree, /src\//);
    assert.match(tree, /one\.ts/);
    assert.match(tree, /\.hidden\.ts/);
    assert.doesNotMatch(tree, /outside-junction|inside-junction|restricted|node_modules|dist\//);
  } finally { f.clean(); }
});

test("capped read never breaks UTF-8 when the byte limit cuts a code point", async () => {
  const f = fixture();
  try {
    f.put("unicode.txt", "A汉🙂B");
    for (const cap of [2, 3, 5, 6, 7]) {
      const value = await readFileCapped(join(f.root, "unicode.txt"), cap);
      assert.equal(value.truncated, true);
      assert.doesNotMatch(value.text, /\uFFFD/);
    }
  } finally { f.clean(); }
});

test("paged read preserves line endings and UTF-8 across chunks and byte limits", async () => {
  const f = fixture();
  try {
    f.put("paged.txt", "x".repeat(65534) + "汉\r\n二\n三");
    const path = join(f.root, "paged.txt");
    const first = await readFilePage(path, 1, 1, 70_000);
    assert.ok(first.text.endsWith("汉\r\n"));
    assert.equal(first.nextStartLine, 2);
    assert.deepEqual(await readFilePage(path, 2, 20, 4), { text: "二\n", nextStartLine: 3 });
    assert.deepEqual(await readFilePage(path, 3, 20, 4), { text: "三", nextStartLine: undefined });
    assert.equal((await readFilePage(path, 4, 20, 4)).text, "");
    await assert.rejects(() => readFilePage(path, 1, 1, 5), /first requested line exceeds/);
  } finally { f.clean(); }
});

test("SQLite confirmation rechecks the current allowlist before opening a database", () => {
  const f = fixture();
  try {
    const pending = sqliteChanges.create({ dbPath: join(f.root, "not-allowed.sqlite"),
      change: { type: "insert", table: "example", columns: ["value"], values: ["x"] },
      diff: "+ x", beforeRows: [] });
    assert.throws(() => sqliteConfirmChange({ ...f.config, sqliteToolsEnabled: true,
      sqliteAllowedDbs: [join(f.root, "allowed.sqlite")] }, pending.id), /not in CTM_SQLITE_ALLOWED_DBS/);
  } finally { f.clean(); }
});

test("workspace validation resolves paths afresh after a junction changes", async () => {
  const f = fixture();
  try {
    const registry = new WorkspaceRegistry(f.config);
    const workspace = await registry.open(f.root);
    await registry.resolveSafe(workspace.id, "inside-junction/one.ts");
    rmSync(join(f.root, "inside-junction"), { recursive: true, force: true });
    symlinkSync(f.external, join(f.root, "inside-junction"), "junction");
    await assert.rejects(registry.resolveSafe(workspace.id, "inside-junction/outside.ts"), /escapes the workspace/);
  } finally { f.clean(); }
});

test("tail pagination preserves blank lines and can read beyond a large prefix", async () => {
  const root = mkdtempSync(join(tmpdir(), "ctm-tail-"));
  try {
    const name = join(root, "log.txt");
    writeFileSync(name, "one\r\n\r\n尾\r\n");
    assert.deepEqual(await readFilePage(name, -2, 1, 100), {text: "\r\n", startLine: -2, nextStartLine: -1});
    assert.deepEqual(await readFilePage(name, -99, 1, 100), {text: "one\r\n", startLine: -3, nextStartLine: -2});
    assert.deepEqual(await readFilePage(name, -1, 1, 100), {text: "尾\r\n", startLine: -1, nextStartLine: undefined});
    writeFileSync(name, "");
    assert.deepEqual(await readFilePage(name, -1, 1, 100), {text: ""});
    const { openSync, writeSync, closeSync } = await import("node:fs");
    const fd = openSync(name, "w");
    try { writeSync(fd, Buffer.from("\nlast\n"), 0, 6, 33 * 1024 * 1024); }
    finally { closeSync(fd); }
    assert.equal((await readFilePage(name, -1, 10, 100)).text, "last\n");
    await assert.rejects(readFilePage(name, -2, 10, 100), /32 MiB scan limit/);
    await assert.rejects(readFilePage(name, -1, 10, 3), /first requested line/);
  } finally { rmSync(root, {recursive:true, force:true}); }
});
