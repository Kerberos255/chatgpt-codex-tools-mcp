import { randomBytes } from "node:crypto";
import { constants, copyFileSync, existsSync, lstatSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { createConnection } from "node:net";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { authHome, prepareAuthHome } from "./tailscale-auth-home.mjs";

const projectRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const password = resolve(authHome, "owner-password.txt");
const state = resolve(authHome, "oauth-state.json");

function regular(path) {
  if (!existsSync(path)) return false;
  if (!lstatSync(path).isFile()) throw new Error("OAuth input and destination must be regular files, not links.");
  return true;
}

function legacyPairs(root) {
  return [
    [resolve(root,"tunnel","tailscale","owner-password.txt"), resolve(root,"tunnel","tailscale","oauth-state.json")],
    [resolve(root,".tailscale-owner-token"), resolve(root,".tailscale-oauth-token-state.json")],
  ];
}

async function requireGatewayStopped() {
  const port = Number(process.env.CTM_TAILSCALE_GATEWAY_PORT || 3334);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error("Invalid OAuth gateway port.");
  await new Promise((resolve, reject) => {
    const s = createConnection({host: "127.0.0.1", port});
    s.setTimeout(1500);
    s.once("connect", () => { s.destroy(); reject(new Error("Stop the old OAuth gateway before migrating.")); });
    s.once("timeout", () => { s.destroy(); reject(new Error("Could not verify that the old OAuth gateway is stopped.")); });
    s.once("error", error => error.code === "ECONNREFUSED" ? resolve() : reject(new Error("Could not verify the old OAuth gateway.")));
  });
}

function same(a,b) { return readFileSync(a).equals(readFileSync(b)); }

async function main() {
  const args = process.argv.slice(2);
  if (args.length) {
    if (args.length !== 2 || args[0] !== "--migrate-from") throw new Error("Usage: node scripts/init-tailscale-oauth.mjs [--migrate-from <previous-install-directory>]");
    await requireGatewayStopped();
    const pairs = legacyPairs(resolve(args[1])).filter(pair => pair.some(regular));
    if (pairs.length !== 1 || !regular(pairs[0][0])) throw new Error("Expected one unambiguous legacy OAuth installation with an owner-password file.");
    const [oldPassword, oldState] = pairs[0];
    prepareAuthHome();
    const migrations = [[oldPassword,password]];
    if (regular(oldState)) migrations.push([oldState,state]);
    else if (regular(state) && (!regular(password) || !same(oldPassword,password))) throw new Error("Legacy installation has no state file but the private destination already has one.");
    for (const [src,dst] of migrations) {
      if (regular(dst) && !same(src,dst)) throw new Error("Existing private OAuth storage differs; nothing was overwritten.");
    }
    for (const [src,dst] of migrations) {
      if (!regular(dst)) copyFileSync(src,dst,constants.COPYFILE_EXCL);
    }
    for (const [src,dst] of migrations) {
      if (!same(src,dst)) throw new Error("OAuth migration verification failed; originals were preserved.");
    }
    // Keep the password as the marker until the optional state copy is safely in place.
    for (const [src] of migrations.reverse()) unlinkSync(src);
    console.log("Migrated existing OAuth storage without altering the credentials or state.");
    return;
  }
  if (legacyPairs(projectRoot).some(pair => pair.some(regular))) {
    throw new Error("Legacy OAuth files found. Stop the old gateway, then rerun with --migrate-from <previous-install-directory>.");
  }
  prepareAuthHome();
  if (regular(password)) {
    console.log("Tailscale Owner Password already exists; leaving it unchanged.");
    return;
  }
  if (regular(state)) throw new Error("Private OAuth state exists without an owner password; refusing to reinitialize.");
  writeFileSync(password, randomBytes(32).toString("base64url") + "\n", { encoding: "utf8", mode: 0o600, flag: "wx" });
  console.log("Created the Tailscale Owner Password in the private runtime directory.");
}
try { await main(); }
catch(error) { console.error(error?.code ? "OAuth storage operation failed: " + error.code : error.message); process.exitCode=1; }
