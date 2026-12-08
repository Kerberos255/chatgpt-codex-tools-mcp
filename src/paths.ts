import { ToolInputError } from "./diagnostics.js";
import { dirname, isAbsolute, relative, resolve, sep } from "node:path";
import { realpath } from "node:fs/promises";
import { createGlobMatcher, type GlobMatcher } from "./globs.js";

export class AccessDeniedError extends ToolInputError {
  constructor(message: string) { super(message); this.name = "AccessDeniedError"; }
}

export function isInsideRoot(path: string, root: string): boolean {
  const rel = relative(resolve(root), resolve(path));
  return rel === "" || (!isAbsolute(rel) && rel !== ".." && !rel.startsWith(`..${sep}`));
}

/** Reserved OAuth runtime storage is never part of a workspace. */
export function assertNotRuntimeSecret(path: string): void {
  const parts = resolve(path).split(/[\\/]/).map(part => part.split(":")[0].replace(/[ .]+$/, "").toLowerCase());
  const leaf = parts.at(-1);
  if (parts.includes("codexmcpauth") ||
      parts.some((part, i) => part === "tunnel" && parts[i + 1] === "tailscale") ||
      leaf === ".tailscale-owner-token" || leaf === ".tailscale-oauth-token-state.json" ||
      leaf === ".tailscale-oauth-token-state.json.tmp") {
    throw new AccessDeniedError("OAuth runtime storage is not available to workspace tools.");
  }
}

export function assertAllowedPath(path: string, allowedRoots: string[]): string {
  const candidate = resolve(path);
  assertNotRuntimeSecret(candidate);
  if (!allowedRoots.some(root => isInsideRoot(candidate, root))) {
    throw new AccessDeniedError("Path is outside allowed roots.");
  }
  return candidate;
}

export function resolveWorkspacePath(root: string, inputPath: string): string {
  const candidate = resolve(root, inputPath);
  if (!isInsideRoot(candidate, root)) throw new AccessDeniedError("Path is outside workspace.");
  return candidate;
}

export function relativeDisplayPath(root: string, path: string): string {
  const rel = relative(root, path);
  return rel ? rel.split(sep).join("/") : ".";
}

const denyMatcherCache = new WeakMap<string[], GlobMatcher>();
const denyDirectoryMatcherCache = new WeakMap<string[], GlobMatcher>();
export function assertNotDenied(path: string, workspaceRoot: string, denyGlobs: string[]): void {
  assertNotRuntimeSecret(path);
  let matcher = denyMatcherCache.get(denyGlobs);
  if (!matcher) {
    matcher = createGlobMatcher(denyGlobs.join(","), { matchBasename: true });
    denyMatcherCache.set(denyGlobs, matcher);
  }
  const rel = relativeDisplayPath(workspaceRoot, path);
  const parts = rel.split("/");
  // Globs such as **/secrets/** must also deny the directory itself.
  let directoryMatcher = denyDirectoryMatcherCache.get(denyGlobs);
  if (!directoryMatcher) {
    directoryMatcher = createGlobMatcher(denyGlobs.filter(pattern => pattern.endsWith("/**"))
      .map(pattern => pattern.slice(0, -3)).join(","), { matchBasename: true });
    denyDirectoryMatcherCache.set(denyGlobs, directoryMatcher);
  }
  for (let i = 1; i <= parts.length; i++) {
    const part = parts.slice(0, i).join("/");
    if (matcher(part) || directoryMatcher(part)) {
      throw new AccessDeniedError(`Path is blocked by deny globs: ${rel}`);
    }
  }
}

/** Find the existing parent for new files so symlink/junction escapes are detected. */
export async function assertRealWorkspacePath(path: string, root: string, allowedRoots: string[], denyGlobs: string[]): Promise<void> {
  const candidate = resolveWorkspacePath(root, path);
  assertAllowedPath(candidate, allowedRoots);
  assertNotDenied(candidate, root, denyGlobs);
  const realRoot = await realpath(root);
  let existing = candidate;
  let realExisting: string;
  for (;;) {
    try { realExisting = await realpath(existing); break; }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      const parent = dirname(existing);
      if (parent === existing) throw new AccessDeniedError("Cannot resolve a safe parent.");
      existing = parent;
    }
  }
  const canonical = resolve(realExisting, relative(existing, candidate));
  if (!isInsideRoot(canonical, realRoot)) throw new AccessDeniedError("Symlink or junction escapes the workspace.");
  const roots = await Promise.all(allowedRoots.map(async value => {
    // Reuse only data resolved during this validation, never across requests.
    if (resolve(value) === resolve(root)) return realRoot;
    if (resolve(value) === resolve(existing)) return realExisting;
    try { return await realpath(value); } catch { return resolve(value); }
  }));
  assertAllowedPath(canonical, roots);
  assertNotDenied(canonical, realRoot, denyGlobs);
}
