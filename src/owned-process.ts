import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { ToolInputError } from "./diagnostics.js";
import { killTree } from "./process-tree.js";

// Execute inside the atomically joined Windows Job Object. Use Node's own no-shell
// spawn so the existing executable search, argv quoting, and cwd/env behavior survive.
const launch = `
  const {spawn} = require("node:child_process");
  const [command, ...args] = process.argv.slice(1);
  const child = spawn(command, args, {shell:false, windowsHide:true, stdio:["pipe","inherit","inherit"]});
  child.stdin.on("error", () => {});
  child.on("error", error => { console.error(error.message); process.exitCode = 127; });
  child.on("exit", (code) => { process.exitCode = code ?? 1; });
`;
const winGuardian = fileURLToPath(new URL("../dist/ctm-win-job.exe", import.meta.url));

export function spawnOwned(command: string, args: string[], cwd: string, env: NodeJS.ProcessEnv): ChildProcessWithoutNullStreams {
  if (process.platform !== "win32") return spawn(command, args, {cwd, env, shell: false, detached: true});
  if (!existsSync(winGuardian)) throw new ToolInputError("Windows managed process launcher is missing. Rebuild or reinstall the package.");
  return spawn(winGuardian, [process.execPath, "--input-type=commonjs", "-e", launch, "--", command, ...args], {
    cwd, env, shell: false, windowsHide: true,
  });
}

export function stopOwned(child: ChildProcessWithoutNullStreams): void {
  if (process.platform !== "win32") { killTree(child); return; }
  // EOF ends this guardian's lease; KILL_ON_JOB_CLOSE cleans its private process tree.
  if (!child.stdin.writableEnded && !child.stdin.destroyed) child.stdin.end();
}

export function forceStopOwned(child: ChildProcessWithoutNullStreams): void {
  // Windows only: killing the guardian by its process handle closes the Job Object.
  // Non-Windows stopOwned already escalates its original process group to SIGKILL.
  if (process.platform === "win32" && child.exitCode === null && child.signalCode === null) child.kill();
}
