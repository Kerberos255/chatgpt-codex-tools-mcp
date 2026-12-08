import { spawnSync } from "node:child_process";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

if (process.platform === "win32") {
  const dist = fileURLToPath(new URL("../dist/", import.meta.url));
  const source = fileURLToPath(new URL("../native/win-job-guardian.cs", import.meta.url));
  const compiler = join(process.env.SystemRoot || "C:\\Windows", "Microsoft.NET", "Framework", "v4.0.30319", "csc.exe");
  mkdirSync(dist, { recursive: true });
  const run = spawnSync(compiler, ["/nologo", "/optimize+", "/target:exe", "/platform:anycpu", "/out:" + join(dist, "ctm-win-job.exe"), source], { stdio: "inherit", windowsHide: true });
  if (run.error) throw run.error;
  if (run.status !== 0) process.exitCode = run.status ?? 1;
}
