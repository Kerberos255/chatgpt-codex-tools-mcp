import { randomUUID } from "node:crypto";
import type { ChildProcessWithoutNullStreams } from "node:child_process";
import { BoundedOutput, resolveProcessCommand, scrubEnv, type ProcessResult } from "./process-runner.js";
import { ToolInputError } from "./diagnostics.js";
import { forceStopOwned, spawnOwned, stopOwned } from "./owned-process.js";

export interface ManagedProcessSnapshot extends ProcessResult {
  id: string;
  command: string;
  args: string[];
  cwd: string;
  running: boolean;
  startedAt: number;
  finishedAt?: number;
  matchedText?: boolean;
  waitedMs?: number;
}

export interface ManagedProcessReadOptions {
  waitMs?: number;
  untilText?: string;
}

interface ManagedProcessEntry {
  id: string;
  command: string;
  args: string[];
  cwd: string;
  child: ChildProcessWithoutNullStreams;
  stdout: BoundedOutput;
  stderr: BoundedOutput;
  exitCode: number | null;
  timedOut: boolean;
  running: boolean;
  startedAt: number;
  finishedAt?: number;
  timer: NodeJS.Timeout;
  stopTimer?: NodeJS.Timeout;
  outputVersion: number;
  waiters: Set<() => void>;
}

const MAX_TRACKED = 128;
const FINISHED_TTL_MS = 10 * 60_000;
const MAX_WAIT_MS = 30_000;
const DEFAULT_TEXT_WAIT_MS = 5_000;
const MAX_TEXT_LENGTH = 256;
const OUTPUT_SETTLE_MS = 100;

export class ManagedProcessStore {
  private readonly processes = new Map<string, ManagedProcessEntry>();
  private stopping = false;

  start(input: {
    command: string;
    args: string[];
    cwd: string;
    timeoutMs: number;
    maxOutputBytes: number;
  }): ManagedProcessSnapshot {
    if (this.stopping) throw new ToolInputError("Service is shutting down; new managed processes are not accepted.");
    this.prune();
    if (this.processes.size >= MAX_TRACKED) throw new ToolInputError("Too many managed processes. Stop or finish existing processes first.");
    const invocation = resolveProcessCommand(input.command, input.args);
    const id = `proc_${randomUUID()}`;
    const child = spawnOwned(invocation.command, invocation.args, input.cwd, scrubEnv(process.env));
    child.stdin.on("error", () => {});
    const entry: ManagedProcessEntry = {
      id, command: input.command, args: input.args, cwd: input.cwd, child,
      stdout: new BoundedOutput(input.maxOutputBytes), stderr: new BoundedOutput(input.maxOutputBytes),
      exitCode: null, timedOut: false, running: true, startedAt: Date.now(),
      outputVersion: 0,
      waiters: new Set(),
      timer: setTimeout(() => {
        entry.timedOut = true;
        requestStop(entry);
      }, input.timeoutMs),
    };
    child.stdout.on("data", (chunk: Buffer) => {
      entry.stdout.append(chunk);
      entry.outputVersion += 1;
      notifyWaiters(entry);
    });
    child.stderr.on("data", (chunk: Buffer) => {
      entry.stderr.append(chunk);
      entry.outputVersion += 1;
      notifyWaiters(entry);
    });
    child.on("error", error => { entry.stderr.append(error.message); entry.outputVersion += 1; finish(entry, null); });
    child.on("close", exitCode => finish(entry, exitCode));
    this.processes.set(id, entry);
    return snapshot(entry);
  }

  async read(id: string, options: ManagedProcessReadOptions = {}): Promise<ManagedProcessSnapshot> {
    const entry = this.get(id);
    const text = options.untilText;
    if (text && text.length > MAX_TEXT_LENGTH) {
      throw new ToolInputError("untilText exceeds 256 characters.");
    }
    const waitMs = normalizeWaitMs(
      options.waitMs !== undefined ? options.waitMs : (text ? DEFAULT_TEXT_WAIT_MS : 0),
    );

    if (text) {
      const started = Date.now();
      let matched = false;
      let version = -1;
      const matches = () => {
        if (version !== entry.outputVersion) {
          version = entry.outputVersion;
          matched = entry.stdout.text().includes(text) || entry.stderr.text().includes(text);
        }
        return matched;
      };
      const waited = !matches() && entry.running && waitMs > 0;
      if (waited) await waitForEntry(entry, waitMs, () => !entry.running || matches());
      const matchedText = matches();
      return { ...snapshot(entry), matchedText,
        waitedMs: waited ? Date.now() - started : 0 };
    }

    if (!entry.running || waitMs <= 0) {
      return snapshot(entry);
    }

    const started = Date.now();
    const initialVersion = entry.outputVersion;
    await waitForEntry(entry, waitMs, () => !entry.running || entry.outputVersion !== initialVersion);
    if (entry.running && entry.outputVersion !== initialVersion) {
      const remaining = waitMs - (Date.now() - started);
      if (remaining > 0) {
        await waitForEntry(entry, Math.min(OUTPUT_SETTLE_MS, remaining), () => !entry.running);
      }
    }
    return {
      ...snapshot(entry),
      waitedMs: Date.now() - started,
    };
  }

  stop(id: string): ManagedProcessSnapshot {
    const entry = this.get(id);
    if (entry.running) requestStop(entry);
    // A successful stop request is not proof of process exit. The 'close' event sets finishedAt.
    return snapshot(entry);
  }

  async shutdown(): Promise<void> {
    this.stopping = true;
    const active = [...this.processes.values()].filter(entry => entry.running);
    const wait = (ms: number) => Promise.all(active.map(entry => waitForEntry(entry, ms, () => !entry.running)));
    // Give short commands a chance to finish before closing the leases.
    await wait(500);
    for (const entry of active) if (entry.running) requestStop(entry);
    await wait(1_500);
    for (const entry of active) if (entry.running) forceStopOwned(entry.child);
  }

  private get(id: string): ManagedProcessEntry {
    this.prune();
    const entry = this.processes.get(id);
    if (!entry) throw new Error(`Unknown or expired process id: ${id}`);
    return entry;
  }

  private prune(): void {
    const now = Date.now();
    for (const [id, entry] of this.processes) {
      if (!entry.running && entry.finishedAt !== undefined && now - entry.finishedAt > FINISHED_TTL_MS) this.processes.delete(id);
    }
    if (this.processes.size >= MAX_TRACKED) {
      for (const [id, entry] of this.processes) {
        if (!entry.running) this.processes.delete(id);
        if (this.processes.size < MAX_TRACKED) break;
      }
    }
  }
}

function normalizeWaitMs(waitMs?: number): number {
  if (waitMs === undefined) return 0;
  if (!Number.isInteger(waitMs) || waitMs < 0 || waitMs > MAX_WAIT_MS) {
    throw new ToolInputError(`waitMs must be an integer between 0 and ${MAX_WAIT_MS}.`);
  }
  return waitMs;
}

function waitForEntry(entry: ManagedProcessEntry, timeoutMs: number, predicate: () => boolean): Promise<void> {
  if (predicate() || timeoutMs <= 0) return Promise.resolve();
  return new Promise<void>(resolve => {
    let settled = false;
    const done = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      entry.waiters.delete(onUpdate);
      resolve();
    };
    const onUpdate = () => {
      if (predicate()) done();
    };
    const timer = setTimeout(done, timeoutMs);
    entry.waiters.add(onUpdate);
  });
}

function notifyWaiters(entry: ManagedProcessEntry): void {
  for (const waiter of [...entry.waiters]) waiter();
}

function requestStop(entry: ManagedProcessEntry): void {
  if (entry.stopTimer) return;
  stopOwned(entry.child);
  entry.stopTimer = setTimeout(() => { if (entry.running) forceStopOwned(entry.child); }, 1_000);
  entry.stopTimer.unref();
}

function finish(entry: ManagedProcessEntry, exitCode: number | null): void {
  if (!entry.running) return;
  entry.running = false;
  entry.exitCode = exitCode;
  entry.finishedAt = Date.now();
  clearTimeout(entry.timer);
  clearTimeout(entry.stopTimer);
  notifyWaiters(entry);
}

function snapshot(entry: ManagedProcessEntry): ManagedProcessSnapshot {
  return {
    id: entry.id, command: entry.command, args: entry.args, cwd: entry.cwd,
    running: entry.running, startedAt: entry.startedAt, finishedAt: entry.finishedAt,
    stdout: entry.stdout.text(), stderr: entry.stderr.text(),
    exitCode: entry.exitCode, timedOut: entry.timedOut,
  };
}
