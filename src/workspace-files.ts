import { open, opendir, lstat, stat, readdir, realpath } from "node:fs/promises";
import { join, relative, sep } from "node:path";
import type { Config } from "./config.js";
import { splitGlobPatterns, type GlobMatcher } from "./globs.js";
import { assertNotDenied, isInsideRoot, relativeDisplayPath } from "./paths.js";
import { parseRipgrepOutputPath, normalizeRipgrepOutputLine } from "./ripgrep-output.js";
import { runProcess } from "./process-runner.js";
import { capText, truncateUtf8 } from "./text.js";
import { ToolInputError } from "./diagnostics.js";

const OMIT_DIRS = new Set(["node_modules", "dist", ".git"]);

function allowedEntry(name: string, path: string, root: string, denyGlobs: string[]): boolean {
  if (OMIT_DIRS.has(name)) return false;
  try { assertNotDenied(path, root, denyGlobs); return true; }
  catch { return false; }
}

/** Stream directory entries; avoid an additional stat for every ordinary file. */
async function* walkFiles(
  root: string,
  start: string,
  denyGlobs: string[],
  exclude: GlobMatcher | null = null,
): AsyncGenerator<{ path: string; relPath: string }> {
  const canonicalRoot = await realpath(root);
  async function* walkDirectory(path: string): AsyncGenerator<{ path: string; relPath: string }> {
    let directory;
    let canonical: string;
    try {
      canonical = await realpath(path);
      if (!isInsideRoot(canonical, canonicalRoot)) return;
      assertNotDenied(canonical, canonicalRoot, denyGlobs);
      directory = await opendir(path);
    } catch { return; }
    // Breaking out of the async iterator closes the directory handle automatically.
    for await (const entry of directory) {
      if (entry.isSymbolicLink()) continue;
      const child = join(path, entry.name);
      if (!allowedEntry(entry.name, child, root, denyGlobs)) continue;
      if ((canonical !== path || canonicalRoot !== root) &&
          !allowedEntry(entry.name, join(canonical, entry.name), canonicalRoot, denyGlobs)) continue;
      const relPath = relativeDisplayPath(root, child);
      if (exclude?.(relPath)) continue;
      if (entry.isDirectory()) yield* walkDirectory(child);
      else if (entry.isFile()) yield { path: child, relPath };
    }
  }
  try {
    assertNotDenied(start, root, denyGlobs);
    const canonicalStart = await realpath(start);
    if (!isInsideRoot(canonicalStart, canonicalRoot)) return;
    assertNotDenied(canonicalStart, canonicalRoot, denyGlobs);
    // Explicitly selected, validated workspace-internal links remain supported.
    const info = await stat(start);
    if (info.isDirectory()) yield* walkDirectory(start);
    else if (info.isFile() && !exclude?.(relativeDisplayPath(root, start))) {
      yield { path: start, relPath: relativeDisplayPath(root, start) };
    }
  } catch (error) {
    // A changing or unreadable subtree must not hide unexpected programming errors.
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "EACCES" || code === "EPERM" || (error as Error).name === "AccessDeniedError") return;
    throw error;
  }
}

export async function readFileCapped(path: string, maxBytes: number): Promise<{ text: string; truncated: boolean }> {
  const handle = await open(path, "r");
  try {
    const info = await handle.stat();
    if (!info.isFile()) throw new Error("Only regular files can be read.");
    const limit = Math.min(info.size, maxBytes);
    const buffer = Buffer.alloc(limit);
    let received = 0;
    while (received < limit) {
      const value = await handle.read(buffer, received, limit - received, received);
      if (!value.bytesRead) break;
      received += value.bytesRead;
    }
    const truncated = info.size > received;
    return { text: (truncated ? truncateUtf8(buffer.subarray(0, received), received) : buffer.subarray(0, received).toString("utf8")) + (truncated ? "\n[file truncated]\n" : ""), truncated };
  } finally { await handle.close(); }
}

const LINE_SCAN_LIMIT = 32 * 1024 * 1024;

/** Find a tail-relative line by scanning only the end of the already opened file. */
async function findTailLine(
  handle: import("node:fs/promises").FileHandle, size: number, requested: number,
): Promise<{ offset: number; line: number }> {
  const block = Buffer.alloc(Math.min(size, 64 * 1024));
  const floor = Math.max(0, size - LINE_SCAN_LIMIT);
  let boundaries = 0;
  for (let end = size; end > floor;) {
    const begin = Math.max(floor, end - block.length);
    const length = end - begin;
    let read = 0;
    while (read < length) {
      const { bytesRead } = await handle.read(block, read, length - read, begin + read);
      if (bytesRead === 0) throw new ToolInputError("File changed while reading its tail; retry with the current file.");
      read += bytesRead;
    }
    const chunk = block.subarray(0, length);
    for (let i = length - 1; i >= 0;) {
      const newline = chunk.lastIndexOf(10, i);
      if (newline < 0) break;
      const pos = begin + newline;
      // A trailing LF terminates the last line, not an extra empty line.
      if (pos !== size - 1 && ++boundaries === -requested) return { offset: pos + 1, line: requested };
      i = newline - 1;
    }
    end = begin;
  }
  if (floor > 0) throw new ToolInputError("The requested tail page exceeds the 32 MiB scan limit. Start closer to the end.");
  return { offset: 0, line: -(boundaries + 1) };
}

/** Read complete lines without buffering skipped lines or exceeding the response byte cap. */
export async function readFilePage(
  path: string, startLine: number, maxLines: number, maxBytes: number,
): Promise<{ text: string; startLine?: number; nextStartLine?: number }> {
  const handle = await open(path, "r");
  try {
    const info = await handle.stat();
    if (!info.isFile()) throw new ToolInputError("File read requires a regular file.");
    if (info.size === 0) return { text: "" };

    const tail = startLine < 0 ? await findTailLine(handle, info.size, startLine) : undefined;
    const first = tail?.line ?? startLine;
    const offset = tail?.offset ?? 0;
    const parts: Buffer[] = [];
    let completeParts = 0;
    let bytes = 0;
    let line = tail?.line ?? 1;
    let scanned = 0;
    const page = (nextStartLine?: number) => ({
      text: Buffer.concat(parts.slice(0, completeParts)).toString("utf8"),
      ...(tail ? { startLine: first } : {}),
      nextStartLine,
    });
    const stream = handle.createReadStream({ autoClose: false, start: offset, end: Math.min(info.size, offset + LINE_SCAN_LIMIT) - 1 });
    for await (const chunk of stream as AsyncIterable<Buffer>) {
      scanned += chunk.length;
      for (let offset = 0; offset < chunk.length;) {
        const newline = chunk.indexOf(10, offset);
        const end = newline < 0 ? chunk.length : newline + 1;
        if (line >= first + maxLines) return page(line);
        if (line >= first) {
          if (bytes + end - offset > maxBytes) {
            if (!completeParts) throw new ToolInputError("The first requested line exceeds the page byte limit. Narrow the file or use the legacy byte-limited read.");
            return page(line);
          }
          parts.push(chunk.subarray(offset, end));
          bytes += end - offset;
          if (newline >= 0) completeParts = parts.length;
        }
        if (newline >= 0) line++;
        offset = end;
      }
    }
    if (scanned >= LINE_SCAN_LIMIT && info.size > offset + LINE_SCAN_LIMIT) {
      if (completeParts && line >= first + maxLines) return page(line);
      throw new ToolInputError("The requested line page exceeds the 32 MiB scan limit. Request fewer lines or narrow the file.");
    }
    // A file may end without a newline; its final line is still complete at EOF.
    completeParts = parts.length;
    return page();
  } finally {
    await handle.close();
  }
}

export async function searchTextFiles(
  config: Config,
  workspaceRoot: string,
  startPath: string,
  pattern: string,
  caseSensitive: boolean,
  contextLines: number,
  maxMatches: number,
  includePatternText: string | undefined,
  excludePatternText: string | undefined,
  includeMatcher: GlobMatcher | null,
  excludeMatcher: GlobMatcher | null,
): Promise<string> {
  const ripgrepOutput = await searchTextFilesWithRipgrep(
    config,
    workspaceRoot,
    startPath,
    pattern,
    caseSensitive,
    contextLines,
    maxMatches,
    includePatternText,
    excludePatternText,
  );
  if (ripgrepOutput !== null) return ripgrepOutput;
  return searchTextFilesFallback(config, workspaceRoot, startPath, pattern, caseSensitive,
    contextLines, maxMatches, includeMatcher, excludeMatcher);
}

export async function searchTextFilesFallback(
  config: Config,
  workspaceRoot: string,
  startPath: string,
  pattern: string,
  caseSensitive: boolean,
  contextLines: number,
  maxMatches: number,
  includeMatcher: GlobMatcher | null,
  excludeMatcher: GlobMatcher | null,
): Promise<string> {
  const needle = caseSensitive ? pattern : pattern.toLowerCase();
  const canonicalRoot = await realpath(workspaceRoot);
  const lines: string[] = [];
  let outputBytes = 0;

  for await (const { path, relPath } of walkFiles(workspaceRoot, startPath, config.denyGlobs, excludeMatcher)) {
    if (lines.length >= maxMatches || outputBytes > config.maxOutputBytes) break;
    if (includeMatcher && !includeMatcher(relPath)) continue;
    let text: string;
    try {
      const canonical = await realpath(path);
      if (!isInsideRoot(canonical, canonicalRoot)) continue;
      assertNotDenied(canonical, canonicalRoot, config.denyGlobs);
      const data = await readFileCapped(path, Math.min(config.maxReadBytes, 128_000));
      text = data.truncated ? data.text.replace(/\n\[file truncated\]\n$/, "") : data.text;
    } catch {
      continue;
    }

    const fileLines = text.split(/\r?\n/);

    for (let index = 0; index < fileLines.length && lines.length < maxMatches && outputBytes <= config.maxOutputBytes; index++) {
      const line = fileLines[index];
      const matchTarget = caseSensitive ? line : line.toLowerCase();
      const matchResult = matchTarget.includes(needle);

      if (matchResult) {
        const displayLine = line.length > 300 ? `${line.slice(0, 300)}...` : line;

        if (contextLines > 0) {
          const contextStart = Math.max(0, index - contextLines);
          const contextEnd = Math.min(fileLines.length - 1, index + contextLines);
          if (contextStart < index) {
            pushSearchLine(`... ${relPath}:${contextStart + 1}-${index} (context)`);
          }
          pushSearchLine(`${relPath}:${index + 1}: ${displayLine}`);
          if (contextEnd > index) {
            pushSearchLine(`... ${relPath}:${index + 2}-${contextEnd + 1} (context)`);
          }
        } else {
          pushSearchLine(`${relPath}:${index + 1}: ${displayLine}`);
        }
      }
    }
  }

  const output = lines.slice(0, maxMatches).join("\n");
  if (Buffer.byteLength(output, "utf8") <= config.maxOutputBytes) return output;
  return capText(output, config.maxOutputBytes);

  function pushSearchLine(line: string): void {
    if (lines.length >= maxMatches || outputBytes > config.maxOutputBytes) return;
    lines.push(line);
    outputBytes += Buffer.byteLength(line, "utf8") + 1;
  }
}

async function searchTextFilesWithRipgrep(
  config: Config,
  workspaceRoot: string,
  startPath: string,
  pattern: string,
  caseSensitive: boolean,
  contextLines: number,
  maxMatches: number,
  includePatternText: string | undefined,
  excludePatternText: string | undefined,
): Promise<string | null> {
  const pathArg = startPath === workspaceRoot ? "." : relative(workspaceRoot, startPath).replace(/\\/g, "/");
  const args = [
    "--no-config",
    "--color",
    "never",
    "--line-number",
    "--no-heading",
    "--null",
    "--with-filename",
    "--fixed-strings",
  ];
  if (!caseSensitive) args.push("--ignore-case");
  if (contextLines > 0) args.push("--context", String(contextLines));

  for (const glob of splitGlobPatterns(includePatternText ?? "")) {
    args.push("--glob", glob);
  }
  for (const glob of splitGlobPatterns(excludePatternText ?? "")) {
    args.push("--glob", `!${glob}`);
  }
  // Negative safety globs come last, so an include cannot override them.
  for (const glob of ["**/node_modules/**", "**/dist/**", "**/.git/**"]) {
    args.push("--glob", `!${glob}`);
  }
  for (const glob of config.denyGlobs) {
    args.push("--iglob", `!${glob.replace(/\\/g, "/")}`);
  }
  args.push("--", pattern, pathArg);

  const result = await runProcess({
    command: "rg",
    args,
    cwd: workspaceRoot,
    timeoutMs: 30_000,
    maxOutputBytes: config.maxOutputBytes,
    terminateOnOutputLimit: true,
  });

  if (result.exitCode === null && /enoent|not found|could not be found/i.test(result.stderr)) return null;
  if (!result.outputLimitReached && result.exitCode === 1) return "";
  if (!result.outputLimitReached && result.exitCode !== 0) return null;

  // An early stop may cut the final line in half; only return complete matches.
  let output = result.stdout;
  if (result.outputLimitReached) {
    output = output.replace(/\n\[output truncated\]\n$/, "");
    output = output.slice(0, output.lastIndexOf("\n") + 1);
  }
  const lines = output.split(/\r?\n/).filter(line => line.length > 0);
  const filteredLines = await filterRipgrepOutputLines(config.denyGlobs, workspaceRoot, lines, maxMatches);
  const formatted = filteredLines.join("\n") + (result.outputLimitReached ? "\n[search output truncated]" : "");
  return capText(formatted, config.maxOutputBytes);
}

async function filterRipgrepOutputLines(denyGlobs: string[], workspaceRoot: string, lines: string[], maxLines: number): Promise<string[]> {
  const output: string[] = [];
  const canonicalRoot = await realpath(workspaceRoot);
  const checked = new Map<string, boolean>();
  for (const line of lines) {
    const relPath = parseRipgrepOutputPath(line);
    if (!relPath && line !== "--") continue;
    if (relPath) {
      if (!checked.has(relPath)) {
        let allowed = false;
        try {
          const candidate = join(workspaceRoot, relPath);
          if (isInsideRoot(candidate, workspaceRoot)) {
            assertNotDenied(candidate, workspaceRoot, denyGlobs);
            const canonical = await realpath(candidate);
            if (isInsideRoot(canonical, canonicalRoot)) {
              assertNotDenied(canonical, canonicalRoot, denyGlobs);
              allowed = true;
            }
          }
        } catch { /* Unresolved or denied paths cannot appear in output. */ }
        checked.set(relPath, allowed);
      }
      if (!checked.get(relPath)) continue;
    }
    if (line === "--" && (output.length === 0 || output[output.length - 1] === "--")) continue;
    output.push(normalizeRipgrepOutputLine(line));
    if (output.length >= maxLines) break;
  }
  while (output[output.length - 1] === "--") output.pop();
  return output;
}

/** Glob matching uses the shared matcher, including hidden and ignored files.
 * A bounded native walk avoids spawning rg and then collecting its complete listing.
 */
export async function findFilesByGlob(
  config: Config,
  workspaceRoot: string,
  startPath: string,
  matcher: GlobMatcher,
  maxResults: number,
): Promise<string[]> {
  const results: string[] = [];
  for await (const file of walkFiles(workspaceRoot, startPath, config.denyGlobs)) {
    if (matcher(file.relPath)) results.push(file.relPath);
    if (results.length >= maxResults) break;
  }
  return results;
}

export async function buildProjectTree(
  config: Config,
  root: string,
  startPath: string,
  currentDepth: number,
  maxDepth: number,
): Promise<string> {
  const lines: string[] = [];
  const maxEntries = 3000;
  const maxBytes = Math.min(config.maxOutputBytes, 60_000);
  let bytes = 0;
  let visited = 0;
  let clipped = false;
  const canonicalRoot = await realpath(root);
  function push(line: string): void {
    if (clipped) return;
    const next = Buffer.byteLength(line, "utf8") + 1;
    if (lines.length >= maxEntries || bytes + next > maxBytes) { clipped = true; return; }
    lines.push(line); bytes += next;
  }
  async function walk(path: string, depth: number, prefix: string): Promise<void> {
    if (clipped || depth > maxDepth) return;
    if (++visited > 15_000) { clipped = true; return; }
    let info;
    let canonical: string;
    try {
      info = depth === currentDepth ? await stat(path) : await lstat(path);
      if (info.isSymbolicLink()) return;
      canonical = await realpath(path);
      if (!isInsideRoot(canonical, canonicalRoot)) return;
      assertNotDenied(canonical, canonicalRoot, config.denyGlobs);
      assertNotDenied(path, root, config.denyGlobs);
    } catch { return; }
    if (!info.isDirectory()) { push(`📄 ${relative(root, path)}`); return; }
    const entries = await readdir(path, { withFileTypes: true });
    const visible = entries.filter(entry => {
      return !entry.isSymbolicLink() &&
        allowedEntry(entry.name, join(path, entry.name), root, config.denyGlobs) &&
        ((canonical === path && canonicalRoot === root) ||
          allowedEntry(entry.name, join(canonical, entry.name), canonicalRoot, config.denyGlobs));
    }).sort((a, b) => a.name.localeCompare(b.name));
    if (depth > 0) push(`${prefix}📁 ${path.split(sep).pop()}/`);
    const childPrefix = depth === 0 ? "" : `${prefix}  `;
    if (depth < maxDepth) {
      for (const entry of visible) {
        if (clipped) break;
        if (entry.isDirectory()) await walk(join(path, entry.name), depth + 1, `${childPrefix}  `);
      }
    }
    for (const entry of visible) {
      if (clipped) break;
      if (entry.isFile()) push(`${childPrefix}📄 ${entry.name}`);
    }
  }
  await walk(startPath, currentDepth, "");
  if (clipped) lines.push("[tree truncated: narrow the path or depth]");
  return lines.join("\n");
}
