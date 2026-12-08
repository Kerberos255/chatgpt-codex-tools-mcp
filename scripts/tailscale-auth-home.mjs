import { execFileSync } from "node:child_process";
import { lstatSync, mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, resolve } from "node:path";

export const authHome = resolve(process.platform === "win32"
  ? (process.env.LOCALAPPDATA || resolve(homedir(), "AppData", "Local"))
  : resolve(homedir(), ".local", "state"), "CodexMcpAuth", "tailscale");

export function prepareAuthHome() {
  const parent = dirname(authHome);
  mkdirSync(parent, { recursive: true, mode: 0o700 });
  if (!lstatSync(parent).isDirectory()) throw new Error("Private OAuth directory must not be a link.");
  if (process.platform === "win32") {
    const ps = resolve(process.env.SystemRoot || "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
    execFileSync(ps, ["-NoProfile", "-NonInteractive", "-Command", [
      "$ErrorActionPreference='Stop'",
      "$identity=[Security.Principal.WindowsIdentity]::GetCurrent().User",
      "$system=New-Object Security.Principal.SecurityIdentifier('S-1-5-18')",
      "$acl=New-Object Security.AccessControl.DirectorySecurity",
      "$acl.SetAccessRuleProtection($true,$false)",
      "$acl.SetOwner($identity)",
      "foreach($sid in @($identity,$system)) { $rule=New-Object Security.AccessControl.FileSystemAccessRule($sid,'FullControl','ContainerInherit,ObjectInherit','None','Allow'); $acl.AddAccessRule($rule) }",
      "[IO.Directory]::SetAccessControl($env:CTM_INTERNAL_AUTH_DIR,$acl)",
    ].join("; ")], { env: {...process.env, CTM_INTERNAL_AUTH_DIR: parent}, windowsHide: true, stdio: "pipe" });
  } else if ((lstatSync(parent).mode & 0o077) !== 0) {
    throw new Error("Private OAuth directory grants access to other users. Set its permissions to 0700 before continuing.");
  }
  mkdirSync(authHome, { mode: 0o700, recursive: true });
  if (!lstatSync(authHome).isDirectory()) throw new Error("Private OAuth storage must not be a link.");
}
