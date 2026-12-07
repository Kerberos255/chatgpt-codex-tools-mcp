import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { computeNext } from "../src/edit-planner.js";
import { ManagedProcessStore } from "../src/managed-processes.js";
import { loadConfig } from "../src/config.js";
import { sqliteSchema } from "../src/sqlite-tools.js";
import { diagnosticCode, requestId } from "../src/diagnostics.js";

const change = (oldText: string, newText: string) => ({ type: "replace_text" as const, path: "fixture.txt", oldText, newText });
test("replace_text matches either newline style and preserves surrounding bytes", () => {
  assert.equal(computeNext("x\r\nfirst\r\nsecond\r\nlast\n", change("first\nsecond", "a\nb")), "x\r\na\r\nb\r\nlast\n");
  assert.equal(computeNext("x\nfirst\nsecond\n", change("first\r\nsecond\r\n", "ok\r\n")), "x\nok\n");
  assert.equal(computeNext("a\r\nb", change("\n", "!")), "a!b");
  assert.throws(() => computeNext("a\nb\na\r\nb", change("a\r\nb", "z")), /ambiguous/);
});

test("exec.read waits for literal stderr across chunks and exits when unmatched", async () => {
  const store = new ManagedProcessStore();
  const started = store.start({ command: process.execPath, args: ["-e",
    "process.stderr.write('[rea'); setTimeout(() => process.stderr.write('dy]'), 80)"],
    cwd: process.cwd(), timeoutMs: 5_000, maxOutputBytes: 4096 });
  try {
    const [hit, miss] = await Promise.all([
      store.read(started.id, { untilText: "[ready]", waitMs: 3000 }),
      store.read(started.id, { untilText: "[READY]", waitMs: 3000 }),
    ]);
    assert.equal(hit.matchedText, true);
    assert.equal(miss.matchedText, false);
    assert.equal(miss.running, false);
  } finally { store.stop(started.id); }
});

test("schema pages and table filtering preserve order and omit oversized SQL", async (t) => {
  const sqlite = await import("node:sqlite").catch(() => null);
  if (!sqlite) return t.skip("Node runtime lacks SQLite");
  const root = await mkdtemp(join(tmpdir(), "ctm-schema-test-"));
  const path = join(root, "fixture.db");
  try {
    const db = new sqlite.DatabaseSync(path);
    try {
      db.exec("CREATE TABLE a (id INTEGER); CREATE TABLE b (id INTEGER); CREATE INDEX b_id ON b(id)");
      db.exec("CREATE TABLE huge (col TEXT DEFAULT '" + "a".repeat(40_000) + "')");
    } finally { db.close(); }
    const cfg = { ...loadConfig({}), sqliteToolsEnabled: true, sqliteAllowedDbs: [path] };
    const first = sqliteSchema(cfg, { limit: 2 });
    const next = sqliteSchema(cfg, { limit: 2, offset: first.nextOffset });
    assert.equal(first.nextOffset, 2);
    assert.deepEqual([...first.rows, ...next.rows].map((row) => "name" in row && row.name), ["b_id", "a", "b"]);
    const omitted = sqliteSchema(cfg, { offset: next.nextOffset });
    assert.equal(omitted.rows[0].sqlOmitted, true);
    assert.equal(omitted.rows[0].sql, null);
    assert.deepEqual(sqliteSchema(cfg, { table: "B" }).rows.map((row) => "name" in row && row.name), ["b_id", "b"]);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("diagnostic IDs and codes do not reflect free-form data", () => {
  const id = requestId("not a diagnostic id");
  assert.equal(requestId(id), id);
  assert.equal(diagnosticCode({ code: "ECONNRESET" }), "ECONNRESET");
  assert.equal(diagnosticCode({ code: "anything else" }), "UNKNOWN");
});
