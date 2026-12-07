import { diagnosticCode, requestId, requestIdHeader, ToolInputError } from "./diagnostics.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { readdir, stat } from "node:fs/promises";
import { createRequire } from "node:module";
import { join } from "node:path";
import express from "express";
import { createHttpGuard } from "./http-guard.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import * as z from "zod/v4";
import { loadConfig } from "./config.js";
import { createGlobMatcher } from "./globs.js";
import { readFileCapped, searchTextFiles, findFilesByGlob, buildProjectTree } from "./workspace-files.js";
import { assertNotDenied, relativeDisplayPath } from "./paths.js";
import { EditStore, type Change, previewChangesWithFingerprints, applyChanges, assertFilesUnchanged } from "./edit-store.js";
import { ManagedProcessStore, type ManagedProcessSnapshot } from "./managed-processes.js";
import { capText } from "./text.js";
import { assertProcessAllowed, runProcess } from "./process-runner.js";
import { redactText, redactValue } from "./redaction.js";
import {
  sqliteSchema,
  sqliteSelect,
  sqlitePreviewChange,
  sqliteConfirmChange,
} from "./sqlite-tools.js";
import { actUi, formatInspectSummary, inspectUi, type UiAction } from "./ui-tools.js";
import { webFetch, webSearch } from "./web.js";
import { captureScreenshot } from "./screenshot.js";
import { WorkspaceRegistry } from "./workspaces.js";
const packageMetadata = createRequire(import.meta.url)("../package.json") as { version?: unknown };
const SERVER_VERSION = typeof packageMetadata.version === "string" ? packageMetadata.version : "0.0.0";

const config = loadConfig();
const canInspectUi = process.platform === "win32" && config.uiInspectEnabled;
const canActUi = canInspectUi && config.uiActEnabled && config.accessMode === "full";
const TOOL_GROUPS = [
  { type: "meta", tools: ["local_status"] },
  { type: "workspace", tools: ["open_workspace"] },
  { type: "files", tools: ["files"] },
  { type: "git", tools: ["git"] },
  { type: "edit", tools: ["edit"] },
  { type: "exec", tools: ["exec"] },
  { type: "sqlite", tools: ["sqlite"] },
  { type: "web", tools: ["web"] },
  { type: "capture", tools: ["screenshot"] },
  ...(canInspectUi ? [{ type: "ui", tools: canActUi ? ["ui_inspect", "ui_act"] : ["ui_inspect"] }] : []),
];
const workspaces = new WorkspaceRegistry(config);
const edits = new EditStore();
const managedProcesses = new ManagedProcessStore();

const payloadLimits = {
  previewEditMaxChanges: 20,
  previewEditMaxTextBytesPerChange: 32_000,
  previewEditMaxTotalTextBytes: 120_000,
  sqliteChangeMaxPayloadBytes: 32_000,
};

const editChangeSchema = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("replace_text"),
    path: z.string().describe("File path relative to workspace root."),
    oldText: z.string().describe("Exact text to find and replace. Use create for new files."),
    newText: z.string().describe("Replacement text."),
  }),
  z.object({
    type: z.literal("replace_range"),
    path: z.string().describe("File path relative to workspace root."),
    startLine: z.number().int().min(1).describe("1-indexed start line."),
    endLine: z.number().int().min(1).describe("1-indexed end line, inclusive."),
    newText: z.string().describe("Replacement text for the line range."),
  }),
  z.object({
    type: z.literal("insert_before"),
    path: z.string().describe("File path relative to workspace root."),
    anchor: z.string().describe("Anchor text to insert before. Uses the first occurrence."),
    text: z.string().describe("Text to insert."),
  }),
  z.object({
    type: z.literal("insert_after"),
    path: z.string().describe("File path relative to workspace root."),
    anchorAfter: z.string().describe("Anchor text to insert after. Uses the first occurrence."),
    text: z.string().describe("Text to insert."),
  }),
  z.object({
    type: z.literal("append"),
    path: z.string().describe("File path relative to workspace root."),
    text: z.string().describe("Text to append to the end of the file."),
  }),
  z.object({
    type: z.literal("create"),
    path: z.string().describe("File path relative to workspace root. The file must not already exist."),
    text: z.string().describe("Full file content."),
  }),
  z.object({
    type: z.literal("overwrite"),
    path: z.string().describe("File path relative to workspace root."),
    newText: z.string().describe("New full file content."),
  }),
  z.object({
    type: z.literal("rename"),
    path: z.string().describe("Current file path relative to workspace root."),
    newPath: z.string().describe("Target path relative to workspace root."),
  }),
  z.object({
    type: z.literal("delete"),
    path: z.string().describe("File path relative to workspace root."),
  }),
]);

const sqliteValueSchema = z.union([z.string(), z.number(), z.null()]);
const sqliteWhereConditionSchema = z.object({
  column: z.string().describe("Column name."),
  operator: z.enum(["=", "!=", ">", "<", ">=", "<=", "LIKE", "IS", "IS NOT"]),
  value: sqliteValueSchema,
});
const sqliteChangeSchema = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("insert"),
    table: z.string().describe("Table name."),
    columns: z.array(z.string()).min(1).describe("Column names."),
    values: z.array(sqliteValueSchema).min(1).describe("Values matching columns order."),
  }),
  z.object({
    type: z.literal("update"),
    table: z.string().describe("Table name."),
    set: z.record(z.string(), sqliteValueSchema).describe("Column=value pairs. Use dot-path keys for jsonSet on text columns, e.g. job_json.enabled."),
    where: z.array(sqliteWhereConditionSchema).optional().describe("AND-joined WHERE conditions."),
    limit: z.number().int().min(1).max(100).optional().describe("Row limit. Defaults to 1. Avoid unbounded updates."),
    expected: z.record(z.string(), z.unknown()).optional().describe("Re-verify these field values on confirm. Prevents stale-preview writes."),
  }),
  z.object({
    type: z.literal("delete"),
    table: z.string().describe("Table name."),
    where: z.array(sqliteWhereConditionSchema).optional().describe("AND-joined WHERE conditions."),
    limit: z.number().int().min(1).max(100).optional().describe("Row limit. Defaults to 1. You must specify a limit or WHERE for deletes."),
    expected: z.record(z.string(), z.unknown()).optional().describe("Re-verify these field values on confirm."),
  }),
]);

const localStatusOutputSchema = z.object({
  result: z.string(),
  ok: z.boolean(),
  name: z.string(),
  version: z.string(),
  accessMode: z.string(),
  allowedRoots: z.array(z.string()),
  toolGroups: z.array(z.object({ type: z.string(), tools: z.array(z.string()) })),
  maxReadBytes: z.number(),
  maxOutputBytes: z.number(),
  maxSessions: z.number(),
  webToolsEnabled: z.boolean(),
  searchProvider: z.string(),
  searxngConfigured: z.boolean(),
  webMaxBytes: z.number(),
  webTimeoutMs: z.number(),
  sqliteToolsEnabled: z.boolean(),
  sqliteAllowedDbs: z.array(z.string()),
  sqliteMaxRows: z.number(),
});

const filesOutputSchema = z.object({
  result: z.string(),
  action: z.enum(["list", "read", "search", "find"]),
  path: z.string(),
  recursive: z.boolean().optional(),
  depth: z.number().int().optional(),
  truncated: z.boolean().optional(),
});

const processResultOutputSchema = z.object({
  result: z.string(),
  stdout: z.string(),
  stderr: z.string(),
  exitCode: z.number().nullable(),
  timedOut: z.boolean(),
  outputLimitReached: z.boolean().optional(),
});

const gitOutputSchema = processResultOutputSchema.extend({
  staged: z.boolean().optional(),
  path: z.string().optional(),
  statOnly: z.boolean().optional(),
});

const editOutputSchema = z.object({
  result: z.string(),
  action_id: z.string(),
  requires_approval: z.boolean().optional(),
  changes: z.array(z.object({
    path: z.string(),
    type: z.enum(["replace_text", "replace_range", "insert_before", "insert_after", "append", "create", "overwrite", "rename", "delete"]),
    diff: z.string(),
  })).optional(),
  applied: z.boolean().optional(),
  changeCount: z.number().int().optional(),
});

const execOutputSchema = processResultOutputSchema.extend({
  process_id: z.string().optional(),
  command: z.string().optional(),
  args: z.array(z.string()).optional(),
  cwd: z.string().optional(),
  running: z.boolean().optional(),
  startedAt: z.number().optional(),
  finishedAt: z.number().optional(),
  matchedText: z.boolean().optional(),
  matchedPattern: z.boolean().optional(),
  waitedMs: z.number().optional(),
});

const sqliteRowSchema = z.record(z.string(), z.unknown());
const sqliteOutputSchema = z.object({
  result: z.string(),
  rows: z.array(sqliteRowSchema).optional(),
  nextOffset: z.number().int().optional(),
  action_id: z.string().optional(),
  requires_approval: z.boolean().optional(),
  beforeRows: z.array(sqliteRowSchema).optional(),
  diff: z.string().optional(),
  applied: z.boolean().optional(),
  change_type: z.enum(["insert", "update", "delete"]).optional(),
  table: z.string().optional(),
});

const webSearchResultSchema = z.object({
  title: z.string(),
  url: z.string(),
  snippet: z.string(),
  engine: z.string().optional(),
});
const screenshotOutputSchema = z.object({
  result: z.string(),
  mode: z.enum(["desktop", "monitor", "window", "region"]),
  width: z.number().int(),
  height: z.number().int(),
  left: z.number().int(),
  top: z.number().int(),
  windowTitle: z.string().optional(),
  method: z.enum(["PrintWindow", "BitBlt"]),
  dpiMode: z.enum(["per-monitor-v2", "system-aware"]),
  savedPath: z.string().optional(),
});

const webOutputSchema = z.object({
  result: z.string(),
  results: z.array(webSearchResultSchema).optional(),
  finalUrl: z.string().optional(),
  status: z.number().int().optional(),
  contentType: z.string().optional(),
  title: z.string().optional(),
  text: z.string().optional(),
  truncated: z.boolean().optional(),
  renderMode: z.enum(["static", "browser"]).optional(),
});

const uiTargetFields = {
  x: z.number().int().optional().describe("Target x coordinate (window-relative physical pixels by default; auto-scaled when imageWidth is set)."),
  y: z.number().int().optional().describe("Target y coordinate."),
  coordSpace: z.enum(["window", "screen"]).default("window").describe("Coordinate origin: window-relative (default) or absolute screen physical pixels."),
  imageWidth: z.number().int().positive().max(20000).optional().describe("If x/y were read from a resized ui_inspect image, pass its imageWidth for exact server-side DPI scaling."),
  automationId: z.string().optional().describe("Optional UIA AutomationId inside the locked window (overrides x/y)."),
  name: z.string().optional().describe("Optional UIA control Name substring inside the locked window (overrides x/y)."),
  controlType: z.string().optional().describe("Optional UIA ControlType filter (e.g. Button, Edit, MenuItem)."),
};

const uiActionSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("focus") }),
  z.object({ type: z.literal("wait"), ms: z.number().int().min(1).max(5000) }),
  z.object({ type: z.literal("click"), ...uiTargetFields }),
  z.object({ type: z.literal("double_click"), ...uiTargetFields }),
  z.object({ type: z.literal("right_click"), ...uiTargetFields }),
  z.object({ type: z.literal("move"), ...uiTargetFields }),
  z.object({
    type: z.literal("drag"),
    ...uiTargetFields,
    toX: z.number().int().describe("Drag destination x in the same coordSpace."),
    toY: z.number().int().describe("Drag destination y in the same coordSpace."),
  }),
  z.object({
    type: z.literal("scroll"),
    ...uiTargetFields,
    deltaY: z.number().int().min(-2400).max(2400).optional().describe("Vertical wheel delta (positive=up, negative=down, 120 per notch)."),
    deltaX: z.number().int().min(-2400).max(2400).optional().describe("Horizontal wheel delta."),
  }),
  z.object({
    type: z.literal("type"),
    text: z.string().min(1).max(4000).describe("Unicode text to type via SendInput (IME-independent)."),
  }),
  z.object({
    type: z.literal("hotkey"),
    keys: z.array(z.string()).min(1).max(4).describe("Key chord such as ['ctrl','s'] or ['enter']. Dangerous OS shortcuts are blocked."),
  }),
]);

const uiWindowEntrySchema = z.object({
  hwnd: z.number().int(),
  title: z.string(),
  pid: z.number().int(),
  processName: z.string(),
  left: z.number().int(),
  top: z.number().int(),
  width: z.number().int(),
  height: z.number().int(),
  minimized: z.boolean(),
  foreground: z.boolean(),
});

const uiNodeSchema = z.object({
  id: z.string(),
  type: z.string(),
  name: z.string().nullable().optional(),
  automationId: z.string().nullable().optional(),
  value: z.string().nullable().optional(),
  enabled: z.boolean(),
  focused: z.boolean(),
  depth: z.number().int(),
  rect: z.array(z.number().int()).nullable().optional(),
  rel: z.array(z.number().int()).nullable().optional(),
});

const uiInspectOutputSchema = z.object({
  result: z.string(),
  mode: z.enum(["desktop", "monitor", "window", "region", "windows"]),
  dpiMode: z.enum(["per-monitor-v2", "system-aware"]),
  windowHandle: z.number().int().optional(),
  windowTitle: z.string().optional(),
  includeScreenshot: z.boolean(),
  format: z.enum(["jpeg", "png"]).optional(),
  method: z.enum(["PrintWindow", "BitBlt"]).optional(),
  left: z.number().int(),
  top: z.number().int(),
  captureWidth: z.number().int(),
  captureHeight: z.number().int(),
  imageWidth: z.number().int().optional(),
  imageHeight: z.number().int().optional(),
  scaleFactor: z.number().optional(),
  windows: z.array(uiWindowEntrySchema).optional(),
  tree: z.array(uiNodeSchema).optional(),
  treeTruncated: z.boolean().optional(),
});

const uiActOutputSchema = z.object({
  result: z.string(),
  windowHandle: z.number().int(),
  windowTitle: z.string(),
  dpiMode: z.enum(["per-monitor-v2", "system-aware"]),
  executedCount: z.number().int(),
  steps: z.array(z.object({
    index: z.number().int(),
    type: z.string(),
    ok: z.boolean(),
    x: z.number().int().optional(),
    y: z.number().int().optional(),
    resolvedControl: z.string().nullable().optional(),
  })),
  afterInspect: uiInspectOutputSchema.omit({ result: true }).optional(),
});

function byteLength(value: string): number {
  return Buffer.byteLength(value, "utf8");
}

function assertMaxBytes(label: string, value: string, maxBytes: number): void {
  const size = byteLength(value);
  if (size > maxBytes) {
    throw new ToolInputError(`${label} is too large (${size} bytes, max ${maxBytes}). Split it into smaller tool calls.`);
  }
}

function assertPreviewEditPayload(changes: unknown[]): void {
  if (changes.length > payloadLimits.previewEditMaxChanges) {
    throw new Error(`edit(action="preview") supports at most ${payloadLimits.previewEditMaxChanges} changes per call. Split the batch.`);
  }
  let totalBytes = 0;
  for (const [index, raw] of changes.entries()) {
    const change = raw && typeof raw === "object" ? raw as Record<string, unknown> : {};
    for (const field of ["oldText", "newText", "text", "anchor", "anchorAfter"]) {
      const value = change[field];
      if (typeof value !== "string") continue;
      const size = byteLength(value);
      totalBytes += size;
      if (size > payloadLimits.previewEditMaxTextBytesPerChange) {
        throw new ToolInputError(`edit(action="preview") changes[${index}].${field} is too large (${size} bytes). Split it into smaller edits.`);
      }
    }
  }
  if (totalBytes > payloadLimits.previewEditMaxTotalTextBytes) {
    throw new ToolInputError(`edit(action="preview") payload is too large (${totalBytes} bytes). Split it into smaller tool calls.`);
  }
}

function assertSqliteChangePayload(change: unknown): void {
  assertMaxBytes('sqlite(action="preview") payload', JSON.stringify(change), payloadLimits.sqliteChangeMaxPayloadBytes);
}

async function assertEditChangePaths(workspaceId: string, changes: Change[]): Promise<void> {
  for (const change of changes) {
    await workspaces.resolveSafe(workspaceId, change.path);
    if (change.type === "rename" && change.newPath) await workspaces.resolveSafe(workspaceId, change.newPath);
  }
}

// --- MCP Server factory ---

function createMcpServer(id: string): McpServer {
  const server = new McpServer(
    {
      name: "chatgpt-codex-tools-mcp",
      title: "ChatGPT Codex Tools",
      version: SERVER_VERSION,
      description: "Compact Codex-style local workspace tools: workspace files, local Git, preview-confirm edits, structured exec with wait/pattern matching, allowlisted SQLite, static/browser public web access, and Windows UIA inspection & batched UI actions.",
    },
    {
      instructions:
        "You are a local coding assistant using a compact workspace-scoped toolbox. Typical workflow:\n" +
        "1. `open_workspace` once to get a workspaceId.\n" +
        "2. Use `files` with action=list/read/search/find; list with recursive=true replaces the old project tree tool.\n" +
        "3. Use `git` with action=status/diff for local Git only; use GitHub-specific tooling for remote operations.\n" +
        "4. Use `edit` action=preview, review its diff, then `edit` action=confirm with actionId.\n" +
        "5. Use `exec` action=run/start/read/stop for structured executable invocation; action=read supports waitMs and untilText.\n" +
        "6. Use `sqlite` action=schema/select/preview/confirm; writes remain preview-then-confirm.\n" +
        "7. Use `web` action=search/fetch for public web access; action=fetch supports render=static (default) or render=browser for JS pages.\n" +
        "8. Use `screenshot` for the existing PNG capture interface. `ui_inspect`, when listed, also reads the Windows control tree.\n" +
        "9. Use `ui_act` only when listed and authorized; it performs window-locked UI batches.\n" +
        "Use preview-then-confirm for writes where that workflow exists.",
    },
  );

  // ============================================================
  // local_status — server info
  // ============================================================

  function registerTool<S extends z.ZodRawShape, O extends z.ZodType>(
    name: string, options: { title: string; description: string; inputSchema: S; outputSchema: O;
      annotations: { readOnlyHint?: boolean; destructiveHint?: boolean; openWorldHint?: boolean } },
    handler: (args: z.output<z.ZodObject<S>>) => Promise<CallToolResult>,
  ) {
    server.registerTool<O, z.ZodRawShape>(name, options, async (args) => {
      const start = Date.now();
      try {
        const result = await handler(args as z.output<z.ZodObject<S>>);
        if (result.isError) console.warn("[mcp-tool]", { id, tool: name, code: "TOOL_ERROR", elapsedMs: Date.now() - start });
        return result;
      } catch (error) {
        const code = diagnosticCode(error);
        console.warn("[mcp-tool]", { id, tool: name, code, elapsedMs: Date.now() - start });
        if (error instanceof ToolInputError || code === "EACCES" || code === "EPERM") {
          const detail = error instanceof ToolInputError ? redactText(error.message) : "Access denied.";
          return { isError: true, content: [{ type: "text", text: "[NON_RETRYABLE] " + detail + " Do not retry unchanged." }] };
        }
        throw error;
      }
    });
  }

  registerTool(
    "local_status",
    {
      title: "Local status",
      description: "Server status, access mode, allowed roots, caps, and optional feature config. Call once to discover what's available.",
      inputSchema: {},
      annotations: { readOnlyHint: true },
      outputSchema: localStatusOutputSchema,
    },
    async () => {
      const status = {
        ok: true,
        name: "chatgpt-codex-tools-mcp",
        version: SERVER_VERSION,
        accessMode: config.accessMode,
        allowedRoots: config.allowedRoots,
        toolGroups: TOOL_GROUPS,
        maxReadBytes: config.maxReadBytes,
        maxOutputBytes: config.maxOutputBytes,
        maxSessions: config.maxSessions,
        webToolsEnabled: config.webToolsEnabled,
        searchProvider: config.searchProvider,
        searxngConfigured: Boolean(config.searxngUrl),
        webMaxBytes: config.webMaxBytes,
        webTimeoutMs: config.webTimeoutMs,
        sqliteToolsEnabled: config.sqliteToolsEnabled,
        sqliteAllowedDbs: config.sqliteAllowedDbs,
        sqliteMaxRows: config.sqliteMaxRows,
      };
      return textResult(JSON.stringify(status, null, 2), status);
    },
  );

  // ============================================================
  // open_workspace — start a workspace session
  // ============================================================

  registerTool(
    "open_workspace",
    {
      title: "Open workspace",
      description: "Open a local project directory under CTM_ALLOWED_ROOTS. Returns a workspaceId you reuse across all other tools. Call this first.",
      inputSchema: {
        path: z.string().describe("Absolute path to a local project directory inside an allowed root."),
      },
      annotations: { readOnlyHint: true },
      outputSchema: z.object({ result: z.string(), workspaceId: z.string(), root: z.string() }),
    },
    async ({ path }) => {
      const workspace = await workspaces.open(path);
      return textResult(`Opened workspace ${workspace.id}\nRoot: ${workspace.root}`, {
        workspaceId: workspace.id,
        root: workspace.root,
      });
    },
  );
  // ============================================================
  // files — list/read/search/find in one workspace tool
  // ============================================================

  registerTool(
    "files",
    {
      title: "Workspace files",
      description: "Inspect workspace files. action=list supports recursive=true + depth for a project tree; action=read/search/find cover text reading, content search, and filename glob search.",
      inputSchema: {
        action: z.enum(["list", "read", "search", "find"]),
        workspaceId: z.string(),
        path: z.string().default(".").describe("Path relative to workspace root."),
        recursive: z.boolean().default(false).describe("For action=list, recursively render a project tree."),
        depth: z.number().int().min(1).max(5).default(3).describe("For recursive list, maximum directory depth."),
        pattern: z.string().optional().describe("Required for search/find."),
        caseSensitive: z.boolean().default(false).describe("For search, enable case-sensitive matching."),
        contextLines: z.number().int().min(0).max(20).default(0).describe("For search, context lines around matches."),
        maxMatches: z.number().int().min(1).max(5000).default(1000).describe("For search, maximum matching lines."),
        maxResults: z.number().int().min(1).max(500).default(100).describe("For find, maximum matching files."),
        include: z.string().optional().describe("For search, only include matching glob paths."),
        exclude: z.string().optional().describe("For search, exclude matching glob paths."),
      },
      annotations: { readOnlyHint: true },
      outputSchema: filesOutputSchema,
    },
    async ({ action, workspaceId, path, recursive, depth, pattern, caseSensitive, contextLines, maxMatches, maxResults, include, exclude }) => {
      const { workspace, absolutePath } = await workspaces.resolveSafe(workspaceId, path);
      const displayPath = relativeDisplayPath(workspace.root, absolutePath);

      if (action === "list") {
        if (recursive) {
          const tree = await buildProjectTree(config, workspace.root, absolutePath, 0, depth);
          return textResult(tree || "(empty)", { action, path: displayPath, recursive, depth });
        }
        const entries = await readdir(absolutePath, { withFileTypes: true });
        const lines = entries
          .filter(entry => {
            try { assertNotDenied(join(absolutePath, entry.name), workspace.root, config.denyGlobs); return true; } catch { return false; }
          })
          .sort((a, b) => a.name.localeCompare(b.name))
          .slice(0, 3000)
          .map(entry => `${entry.isDirectory() ? "dir " : "file"} ${entry.name}`)
          .join("\n");
        return textResult(capText(lines || "(empty)", config.maxOutputBytes), { action, path: displayPath, recursive: false });
      }

      if (action === "read") {
        const content = await readFileCapped(absolutePath, config.maxReadBytes);
        return textResult(content.text, { action, path: displayPath, truncated: content.truncated });
      }

      if (!pattern) throw new ToolInputError(`pattern is required for files action=${action}.`);
      if (action === "search") {
        const includeMatcher = include ? createGlobMatcher(include, { matchBasename: true }) : null;
        const excludeMatcher = exclude ? createGlobMatcher(exclude, { matchBasename: true }) : null;
        const output = await searchTextFiles(
          config,
          workspace.root,
          absolutePath,
          pattern,
          caseSensitive,
          contextLines,
          maxMatches,
          include,
          exclude,
          includeMatcher,
          excludeMatcher,
        );
        return textResult(output || "(no matches)", { action, path: displayPath });
      }

      const matcher = createGlobMatcher(pattern, { matchBasename: true });
      const results = await findFilesByGlob(config, workspace.root, absolutePath, matcher, maxResults);
      return textResult(capText(results.length > 0 ? results.join("\n") : "(no matching files)", config.maxOutputBytes), { action, path: displayPath });
    },
  );

  // ============================================================
  // git — local status/diff only
  // ============================================================

  registerTool(
    "git",
    {
      title: "Local Git",
      description: "Inspect the local Git working tree. action=status runs git status --short; action=diff reviews staged/unstaged diffs. Remote GitHub operations belong in GitHub/gh tooling.",
      inputSchema: {
        action: z.enum(["status", "diff"]),
        workspaceId: z.string(),
        staged: z.boolean().default(false),
        path: z.string().optional(),
        statOnly: z.boolean().default(false),
        maxBytes: z.number().int().positive().max(config.maxOutputBytes).default(config.maxOutputBytes),
      },
      annotations: { readOnlyHint: true },
      outputSchema: gitOutputSchema,
    },
    async ({ action, workspaceId, staged, path, statOnly, maxBytes }) => {
      if (action === "status") return gitTool(workspaceId, ["status", "--short"]);
      return gitDiffTool(workspaceId, { staged, path, statOnly, maxBytes });
    },
  );

  // ============================================================
  // edit — preview/confirm file changes
  // ============================================================

  registerTool(
    "edit",
    {
      title: "Edit files",
      description: "Preview or confirm bounded workspace edits. Use action=preview first; apply only with action=confirm and the returned actionId.",
      inputSchema: {
        action: z.enum(["preview", "confirm"]),
        workspaceId: z.string().optional().describe("Required for preview."),
        changes: z.array(editChangeSchema).min(1).optional().describe("Required for preview."),
        actionId: z.string().optional().describe("Required for confirm."),
      },
      annotations: { readOnlyHint: false, destructiveHint: false },
      outputSchema: editOutputSchema,
    },
    async ({ action, workspaceId, changes, actionId }) => {
      if (action === "preview") {
        if (!workspaceId || !changes) throw new ToolInputError("workspaceId and changes are required for edit action=preview.");
        const typedChanges = changes as Change[];
        assertPreviewEditPayload(typedChanges);
        await assertEditChangePaths(workspaceId, typedChanges);
        const { absolutePath } = await workspaces.resolveSafe(workspaceId, ".");
        const { fingerprints, diffs } = await previewChangesWithFingerprints(absolutePath, typedChanges);
        const pending = edits.create({ workspaceId, changes: typedChanges, diffs, fingerprints });
        const combinedDiff = diffs.map((d) => `--- ${d.path} (${d.type}) ---\n${d.diff}`).join("\n\n");
        return textResult(`Pending edit: ${pending.id}\n\n${combinedDiff}`, {
          action_id: pending.id,
          requires_approval: true,
          changes: diffs,
        });
      }

      if (!actionId) throw new ToolInputError("actionId is required for edit action=confirm.");
      const pending = edits.take(actionId);
      await assertEditChangePaths(pending.workspaceId, pending.changes);
      const { absolutePath } = await workspaces.resolveSafe(pending.workspaceId, ".");
      await assertFilesUnchanged(absolutePath, pending.fingerprints);
      await applyChanges(absolutePath, pending.changes, {
        expectedFingerprints: pending.fingerprints,
        validatePath: async path => { await workspaces.resolveSafe(pending.workspaceId, path); },
      });
      return textResult(`Applied ${pending.changes.length} change(s) from ${actionId}`, {
        applied: true,
        action_id: actionId,
        changeCount: pending.changes.length,
      });
    },
  );

  // ============================================================
  // exec — run/start/read/stop structured processes
  // ============================================================

  registerTool(
    "exec",
    {
      title: "Execute process",
      description: "Run or manage structured executables. In full mode, supports PowerShell -Command/-File with high-risk operation checks; action=read supports waitMs and untilText to avoid busy polling.",
      inputSchema: {
        action: z.enum(["run", "start", "read", "stop"]),
        workspaceId: z.string().optional().describe("Required for run/start."),
        command: z.string().optional().describe("Required for run/start."),
        args: z.array(z.string()).default([]),
        workingDirectory: z.string().default("."),
        timeoutSeconds: z.number().int().positive().max(3600).optional(),
        maxBytes: z.number().int().positive().max(config.maxOutputBytes).optional(),
        processId: z.string().optional().describe("Required for read/stop."),
        waitMs: z.number().int().min(0).max(30000).optional().describe("For action=read, wait up to N ms for new output, untilText match, or process exit."),
        untilText: z.string().max(256).optional().describe("Literal, case-sensitive stdout/stderr substring; defaults waitMs to 5000."),
        untilPattern: z.string().max(256).optional().describe("Deprecated. Plain legacy markers only; use untilText, not a regular expression."),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
      outputSchema: execOutputSchema,
    },
    async ({ action, workspaceId, command, args, workingDirectory, timeoutSeconds, maxBytes, processId, waitMs, untilText, untilPattern }) => {
      if (action === "read" || action === "stop") {
        if (!processId) throw new ToolInputError(`processId is required for exec action=${action}.`);
        return action === "read"
          ? managedProcessResult(await managedProcesses.read(processId, { waitMs, untilText, untilPattern }))
          : managedProcessResult(managedProcesses.stop(processId));
      }

      if (!workspaceId || !command) throw new ToolInputError(`workspaceId and command are required for exec action=${action}.`);
      const { absolutePath } = await workspaces.resolveSafe(workspaceId, workingDirectory);
      assertProcessAllowed(command, args, config.accessMode, {
        cwd: absolutePath,
        allowedRoots: config.allowedRoots,
        denyGlobs: config.denyGlobs,
      });
      const dirStat = await stat(absolutePath);
      if (!dirStat.isDirectory()) throw new ToolInputError(`workingDirectory is not a directory: ${workingDirectory}`);
      const outputLimit = Math.min(maxBytes ?? config.maxOutputBytes, config.maxOutputBytes);

      if (action === "run") {
        const timeout = Math.min(timeoutSeconds ?? 30, 300);
        const result = await runProcess({ command, args, cwd: absolutePath, timeoutMs: timeout * 1000, maxOutputBytes: outputLimit });
        return textResult(formatProcessResult(result), result);
      }

      const timeout = Math.min(timeoutSeconds ?? 300, 3600);
      return managedProcessResult(managedProcesses.start({
        command,
        args,
        cwd: absolutePath,
        timeoutMs: timeout * 1000,
        maxOutputBytes: outputLimit,
      }));
    },
  );

  // ============================================================
  // sqlite — schema/select/preview/confirm in one tool
  // ============================================================

  registerTool(
    "sqlite",
    {
      title: "SQLite",
      description: "Allowlisted SQLite inspection and structured writes. action=schema/select are read-only; preview/confirm preserve the two-step write workflow.",
      inputSchema: {
        action: z.enum(["schema", "select", "preview", "confirm"]),
        dbPath: z.string().optional(),
        sql: z.string().optional().describe("Required for select; SELECT/WITH or safe PRAGMA only."),
        params: z.array(z.union([z.string(), z.number(), z.null()])).default([]),
        limit: z.number().int().positive().max(config.sqliteMaxRows).optional(),
        schemaTable: z.string().min(1).max(256).optional().describe("For schema, only this table or view and objects attached to it."),
        schemaOffset: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER).optional().describe("For schema, continue with nextOffset from the previous response."),
        change: sqliteChangeSchema.optional().describe("Required for preview."),
        actionId: z.string().optional().describe("Required for confirm."),
      },
      annotations: { readOnlyHint: false, destructiveHint: false },
      outputSchema: sqliteOutputSchema,
    },
    async ({ action, dbPath, sql, params, limit, schemaTable, schemaOffset, change, actionId }) => {
      if (!config.sqliteToolsEnabled) throw new ToolInputError("SQLite tools are disabled. Enable sqlite in config.json or CTM_SQLITE_TOOLS=1.");
      if (action === "schema") {
        const page = sqliteSchema(config, { dbPath, table: schemaTable, offset: schemaOffset, limit });
        return textResult(JSON.stringify(page), page);
      }
      if (action === "select") {
        if (!sql) throw new ToolInputError("sql is required for sqlite action=select.");
        const rows = sqliteSelect(config, { dbPath, sql, params, limit: limit ?? config.sqliteMaxRows });
        return textResult(JSON.stringify(rows, null, 2), { rows });
      }
      if (action === "preview") {
        if (!change) throw new ToolInputError("change is required for sqlite action=preview.");
        assertSqliteChangePayload(change);
        const { action: pending, beforeRows, diff } = sqlitePreviewChange(config, { dbPath, change: change as any });
        return textResult(`Pending sqlite change: ${pending.id}\n\n${diff}`, {
          action_id: pending.id,
          requires_approval: true,
          beforeRows,
          diff,
        });
      }
      if (!actionId) throw new ToolInputError("actionId is required for sqlite action=confirm.");
      const result = sqliteConfirmChange(config, actionId);
      return textResult(`Applied sqlite change: ${actionId} (${result.change_type} on ${result.table})`, result);
    },
  );

  // ============================================================
  // web — search/fetch in one tool
  // ============================================================

  registerTool(
    "web",
    {
      title: "Web",
      description: "Configured public web access. action=search queries SearXNG; action=fetch retrieves public HTTP(S) while blocking private/local targets. Supports format=raw/text and render=static (default) or render=browser for JS-rendered pages.",
      inputSchema: {
        action: z.enum(["search", "fetch"]),
        query: z.string().optional().describe("Required for search."),
        limit: z.number().int().min(1).max(10).default(5),
        url: z.string().url().optional().describe("Required for fetch."),
        format: z.enum(["raw", "text"]).default("raw").describe("Fetch output: original response (raw) or readable HTML text. Default raw preserves compatibility."),
        render: z.enum(["static", "browser"]).default("static").describe("Fetch rendering mode: static HTTP GET (default) or headless browser for dynamic JS pages."),
        waitUntil: z.enum(["load", "domcontentloaded", "networkidle"]).default("networkidle").describe("For render=browser, navigation readiness condition."),
      },
      annotations: { readOnlyHint: true, openWorldHint: true },
      outputSchema: webOutputSchema,
    },
    async ({ action, query, limit, url, format, render, waitUntil }) => {
      if (!config.webToolsEnabled) throw new ToolInputError("Web tools are disabled. Enable web in config.json or CTM_WEB_TOOLS=1.");
      if (action === "search") {
        if (!query) throw new ToolInputError("query is required for web action=search.");
        const results = await webSearch(config, query, limit);
        return textResult(
          results.length === 0 ? "(no results)" : results.map((r) => `- ${r.title}\n  ${r.url}\n  ${r.snippet}`).join("\n\n"),
          { results },
        );
      }
      if (!url) throw new ToolInputError("url is required for web action=fetch.");
      const result = await webFetch(config, url, format, { render, waitUntil });
      return textResult(
        [
          `final_url: ${result.finalUrl}`,
          `status: ${result.status}`,
          `render: ${result.renderMode}`,
          `content_type: ${result.contentType}`,
          result.truncated ? "[output truncated]\n" : "",
          result.text.slice(0, config.maxReadBytes),
        ].filter(Boolean).join("\n"),
        result,
      );
    },
  );

  // ============================================================
  // ui_inspect — read-only Windows UIA tree + screenshot inspection
  // ============================================================

  if (canInspectUi) {
    registerTool(
      "ui_inspect",
      {
        title: "Inspect Windows UI",
        description: "Read-only Windows UI inspection: returns UIA control tree, visible window list, and screenshot (enabled by default; jpeg@1280px by default to save context, or png for lossless native physical pixels). Supports cropping by coordinates or by UIA automationId/elementName in window mode.",
        inputSchema: {
          mode: z.enum(["desktop", "monitor", "window", "region", "windows"]).default("desktop").describe("desktop/monitor/window/region inspect + capture; windows lists visible windows."),
          monitor: z.number().int().min(0).default(0),
          windowTitle: z.string().optional().describe("For window mode, case-insensitive title substring."),
          windowHandle: z.number().int().positive().optional().describe("For window mode, target HWND integer."),
          x: z.number().int().optional().describe("Physical pixels: absolute screen x for region; window-relative x for window crop."),
          y: z.number().int().optional().describe("Physical pixels: absolute screen y for region; window-relative y for window crop."),
          width: z.number().int().positive().max(20000).optional(),
          height: z.number().int().positive().max(20000).optional(),
          automationId: z.string().optional().describe("In window mode, crop around the matching UIA AutomationId control."),
          elementName: z.string().optional().describe("In window mode, crop around the matching UIA control Name substring."),
          includeScreenshot: z.boolean().optional().describe("Include image in response (default true for desktop/monitor/window/region, false for windows)."),
          format: z.enum(["jpeg", "png"]).default("jpeg").describe("Image format: jpeg (compact default) or png (lossless native pixels by default)."),
          quality: z.number().int().min(30).max(100).default(82).describe("JPEG quality (30-100)."),
          maxWidth: z.number().int().min(0).max(20000).optional().describe("Max image width in pixels; 0 disables resizing (defaults to 1280 for jpeg, 0 for png)."),
          includeTree: z.boolean().optional().describe("Include Windows UIA control tree (default true except mode=windows)."),
          treeDepth: z.number().int().min(1).max(8).default(4).describe("Max UIA tree depth."),
          maxNodes: z.number().int().min(1).max(400).default(150).describe("Max UIA control nodes returned."),
        },
        annotations: { readOnlyHint: true },
        outputSchema: uiInspectOutputSchema,
      },
      async (args) => {
        const inspected = await inspectUi(args);
        const { imageData, mimeType, ...meta } = inspected;
        const redactedSummary = redactText(formatInspectSummary(meta));
        const structuredContent = redactValue({
          result: redactedSummary,
          ...meta,
        }) as Record<string, unknown>;
        const content: Array<{ type: "text"; text: string } | { type: "image"; data: string; mimeType: string }> = [
          { type: "text", text: redactedSummary },
        ];
        if (imageData && mimeType) {
          content.push({ type: "image", data: imageData, mimeType });
        }
        return { content, structuredContent };
      },
    );
  }

  // ============================================================
  // ui_act — window-locked batched UI actions (full mode only)
  // ============================================================

  if (canActUi) {
    registerTool(
      "ui_act",
      {
        title: "Act on Windows UI",
        description: "Execute a window-locked batch of UI actions (focus, click, double_click, right_click, move, drag, scroll, type, hotkey, wait) in full mode. Supports server-side DPI/imageWidth coordinate scaling and UIA control targeting, blocks dangerous OS shortcuts, and optionally returns a refreshed post-action ui_inspect.",
        inputSchema: {
          windowHandle: z.number().int().positive().optional().describe("Locked target window HWND (preferred)."),
          windowTitle: z.string().optional().describe("Unambiguous case-insensitive window title substring when windowHandle is omitted."),
          autoFocus: z.boolean().default(true).describe("Bring the locked window to foreground before running actions."),
          actions: z.array(uiActionSchema).min(1).max(20).describe("Ordered batch of UI actions to execute inside the locked window."),
          afterInspect: z.boolean().default(true).describe("Capture refreshed window UIA tree and screenshot after completing the batch."),
          includeScreenshot: z.boolean().default(true).describe("Include screenshot in afterInspect."),
          includeTree: z.boolean().default(true).describe("Include UIA tree in afterInspect."),
          format: z.enum(["jpeg", "png"]).default("jpeg"),
          quality: z.number().int().min(30).max(100).default(82),
          maxWidth: z.number().int().min(0).max(20000).optional(),
          treeDepth: z.number().int().min(1).max(8).default(4),
          maxNodes: z.number().int().min(1).max(400).default(120),
        },
        annotations: { readOnlyHint: false, destructiveHint: false },
        outputSchema: uiActOutputSchema,
      },
      async (args) => {
        const acted = await actUi({
          ...args,
          actions: args.actions as UiAction[],
        });
        const { imageData, mimeType, ...meta } = acted;
        const stepLines = meta.steps.map(s =>
          `  #${s.index} ${s.type}` +
          (s.resolvedControl ? ` [${s.resolvedControl}]` : "") +
          (s.x !== undefined && s.y !== undefined ? ` @(${s.x},${s.y})` : ""),
        );
        const summaryParts = [
          `ui_act executed ${meta.executedCount} action(s) on hwnd=${meta.windowHandle} "${meta.windowTitle}" (dpi=${meta.dpiMode})`,
          ...stepLines,
          meta.afterInspect ? "\n" + formatInspectSummary(meta.afterInspect) : undefined,
        ].filter(Boolean);
        const redactedSummary = redactText(summaryParts.join("\n"));
        const structuredContent = redactValue({
          result: redactedSummary,
          ...meta,
        }) as Record<string, unknown>;
        const content: Array<{ type: "text"; text: string } | { type: "image"; data: string; mimeType: string }> = [
          { type: "text", text: redactedSummary },
        ];
        if (imageData && mimeType) {
          content.push({ type: "image", data: imageData, mimeType });
        }
        return { content, structuredContent };
      },
    );
  }
  // ============================================================
  // screenshot — return desktop/window pixels directly to ChatGPT
  // ============================================================

  registerTool(
    "screenshot",
    {
      title: "Screenshot",
      description: "Capture the current Windows desktop, monitor, window, or region in physical pixels and return a PNG image. In window mode, optional x/y/width/height crop relative to the selected window. Title matches must be unique. Use only when asked to inspect UI. Optional savePath must be inside an open workspace.",
      inputSchema: {
        mode: z.enum(["desktop", "monitor", "window", "region"]).default("desktop"),
        workspaceId: z.string().optional().describe("Required only when savePath is used."),
        monitor: z.number().int().min(0).default(0),
        windowTitle: z.string().optional().describe("For window mode, case-insensitive title substring."),
        windowHandle: z.number().int().positive().optional().describe("For window mode, optional HWND as an integer."),
        x: z.number().int().optional().describe("Physical pixels: absolute screen x for region; window-relative x for a window crop (default 0)."),
        y: z.number().int().optional().describe("Physical pixels: absolute screen y for region; window-relative y for a window crop (default 0)."),
        width: z.number().int().positive().max(20000).optional(),
        height: z.number().int().positive().max(20000).optional(),
        savePath: z.string().optional().describe("Optional workspace-relative PNG path. Omit to avoid writing a file."),
      },
      annotations: { readOnlyHint: false, destructiveHint: false },
      outputSchema: screenshotOutputSchema,
    },
    async ({ mode, workspaceId, monitor, windowTitle, windowHandle, x, y, width, height, savePath }) => {
      let absoluteSavePath: string | undefined;
      let displaySavePath: string | undefined;
      if (savePath) {
        if (!workspaceId) throw new ToolInputError("workspaceId is required when screenshot savePath is used.");
        const resolved = await workspaces.resolveSafe(workspaceId, savePath);
        absoluteSavePath = resolved.absolutePath;
        displaySavePath = relativeDisplayPath(resolved.workspace.root, resolved.absolutePath);
      }

      const shot = await captureScreenshot({
        mode,
        monitor,
        windowTitle,
        windowHandle,
        x,
        y,
        width,
        height,
        savePath: absoluteSavePath,
      });
      const matchedWindowTitle = shot.windowTitle ? redactText(shot.windowTitle) : undefined;
      const summary = [
        `Captured ${mode} screenshot: ${shot.width}x${shot.height}`,
        matchedWindowTitle ? `window: ${matchedWindowTitle}` : undefined,
        displaySavePath ? `saved: ${displaySavePath}` : "saved: no (returned in-memory)",
      ].filter(Boolean).join("\n");
      const redactedSummary = redactText(summary);
      const structuredContent = redactValue({
        result: redactedSummary,
        mode,
        width: shot.width,
        height: shot.height,
        left: shot.left,
        top: shot.top,
        method: shot.method,
        dpiMode: shot.dpiMode,
        windowTitle: matchedWindowTitle,
        savedPath: displaySavePath,
      }) as Record<string, unknown>;
      return {
        content: [
          { type: "text" as const, text: redactedSummary },
          { type: "image" as const, data: shot.data, mimeType: shot.mimeType },
        ],
        structuredContent,
      };
    },
  );

  return server;
}

// --- Git helper ---

async function gitTool(workspaceId: string, args: string[]) {
  const workspace = workspaces.get(workspaceId);
  const result = await runProcess({ command: "git", args, cwd: workspace.root, timeoutMs: 30_000, maxOutputBytes: config.maxOutputBytes });
  return textResult(formatProcessResult(result), result);
}

async function gitDiffTool(
  workspaceId: string,
  options: { staged: boolean; path?: string; statOnly: boolean; maxBytes: number },
) {
  const workspace = workspaces.get(workspaceId);
  const maxBytes = Math.min(options.maxBytes ?? config.maxOutputBytes, config.maxOutputBytes);
  let pathspec: string | undefined;

  if (options.path) {
    const { absolutePath } = await workspaces.resolveSafe(workspaceId, options.path);
    pathspec = relativeDisplayPath(workspace.root, absolutePath);
  }

  const baseArgs = ["diff"];
  if (options.staged) baseArgs.push("--cached");
  const pathArgs = pathspec ? ["--", pathspec] : [];

  const args = [...baseArgs, options.statOnly ? "--stat" : "--patch-with-stat", ...pathArgs];
  const result = await runProcess({
    command: "git",
    args,
    cwd: workspace.root,
    timeoutMs: 30_000,
    maxOutputBytes: maxBytes,
  });
  return textResult(formatProcessResult(result), {
    ...result,
    staged: options.staged,
    path: pathspec,
    statOnly: options.statOnly,
  });
}

// --- Result helper ---

function textResult(text: string, structuredContent: object = {}) {
  const redactedText = redactText(text);
  const redactedStructuredContent = redactValue(structuredContent) as Record<string, unknown>;
  // Keep the separately redacted result authoritative, without scanning it twice.
  redactedStructuredContent.result = redactedText;
  return {
    content: [{ type: "text" as const, text: redactedText }],
    structuredContent: redactedStructuredContent,
  };
}



function managedProcessResult(snapshot: ManagedProcessSnapshot) {
  return textResult(
    [
      `process_id: ${snapshot.id}`,
      `running: ${snapshot.running}`,
      `exit_code: ${snapshot.exitCode}`,
      `timed_out: ${snapshot.timedOut}`,
      snapshot.matchedText !== undefined ? "matched_text: " + snapshot.matchedText : undefined,
      snapshot.matchedPattern !== undefined ? `matched_pattern: ${snapshot.matchedPattern}` : undefined,
      snapshot.waitedMs !== undefined ? `waited_ms: ${snapshot.waitedMs}` : undefined,
      snapshot.stdout ? `stdout:\n${snapshot.stdout}` : undefined,
      snapshot.stderr ? `stderr:\n${snapshot.stderr}` : undefined,
    ].filter(Boolean).join("\n"),
    {
      process_id: snapshot.id,
      command: snapshot.command,
      args: snapshot.args,
      cwd: snapshot.cwd,
      running: snapshot.running,
      startedAt: snapshot.startedAt,
      finishedAt: snapshot.finishedAt,
      matchedText: snapshot.matchedText,
      matchedPattern: snapshot.matchedPattern,
      waitedMs: snapshot.waitedMs,
      stdout: snapshot.stdout,
      stderr: snapshot.stderr,
      exitCode: snapshot.exitCode,
      timedOut: snapshot.timedOut,
    },
  );
}

// --- Process result formatter ---

function formatProcessResult(result: { stdout: string; stderr: string; exitCode: number | null; timedOut: boolean }): string {
  return [
    `exit_code: ${result.exitCode}`,
    `timed_out: ${result.timedOut}`,
    result.stdout ? `stdout:\n${result.stdout}` : undefined,
    result.stderr ? `stderr:\n${result.stderr}` : undefined,
  ].filter(Boolean).join("\n");
}

// ============================================================
// Express server setup
// ============================================================

const app = express();
app.disable("x-powered-by");
app.use((req, res, next) => {
  const start = Date.now();
  const id = requestId(req.get(requestIdHeader));
  if (req.path === "/mcp") res.setHeader(requestIdHeader, id);
  res.once("finish", () => {
    if (req.path === "/mcp" || req.path === "/healthz") {
      console.log(`${req.method} ${req.path} -> ${res.statusCode} ${Date.now() - start}ms id=${id}`);
    }
  });
  res.once("close", () => {
    if (req.path === "/mcp" && !res.writableFinished) {
      console.warn("[mcp-http]", { id, stage: "response-closed", elapsedMs: Date.now() - start });
    }
  });
  next();
});
app.use("/mcp", createHttpGuard(config.httpGuard));
app.use(express.json({ limit: "4mb" }));
app.get("/healthz", (_req, res) => res.json({ ok: true, name: "chatgpt-codex-tools-mcp" }));

// Stateless Streamable HTTP keeps ChatGPT windows independent from in-memory MCP
// session IDs. A fresh transport/server pair per request also prevents request-ID
// collisions between clients and survives MCP process restarts without stale sessions.
app.all("/mcp", async (req, res) => {
  const transport = new StreamableHTTPServerTransport({
    sessionIdGenerator: undefined,
  });

  res.on("close", () => {
    void transport.close();
  });

  try {
    await createMcpServer(String(res.getHeader(requestIdHeader))).connect(transport);
    await transport.handleRequest(req, res, req.body);
  } catch (error) {
    const id = String(res.getHeader(requestIdHeader));
    console.warn("[mcp-http]", { id, stage: "transport", code: diagnosticCode(error) });
    if (!res.headersSent) res.status(500).json({ error: "MCP transport failed", requestId: id });
    else res.destroy();
  }
});

app.listen(config.port, config.host, () => {
  console.log(`chatgpt-codex-tools-mcp listening on http://${config.host}:${config.port}/mcp`);
  console.log(`allowed roots: ${config.allowedRoots.join(", ")}`);
  console.log(`access mode: ${config.accessMode}`);
  console.log(`HTTP Host guard: ${config.httpGuard.checkHost ? "enabled" : "disabled by configuration"}; Origin guard: enabled`);
  console.log("auth: no authentication (use only behind a private/local tunnel)");
});
