import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { TailscaleOwnerOAuthProvider } from "../src/tailscale-oauth.js";

const geminiCallbacks = ["r", "a"].flatMap((type) =>
  ["-sandbox", "-test", ""].map((environment) =>
    `https://oauth-redirect${environment}.googleusercontent.com/${type}/synthetic`,
  ),
);

function withRegistration(run: (register: (redirectUris: string[]) => unknown) => void): void {
  const dir = mkdtempSync(join(tmpdir(), "ctm-oauth-callback-"));
  try {
    const provider = new TailscaleOwnerOAuthProvider(
      "synthetic-test-only-owner-value",
      new URL("https://mcp.example.test/mcp"),
      join(dir, "oauth.json"),
    );
    const store = provider.clientsStore;
    assert.ok(store.registerClient);
    run((redirect_uris) => store.registerClient!({
      redirect_uris,
      token_endpoint_auth_method: "none",
      grant_types: ["authorization_code"],
      response_types: ["code"],
    }));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test("Gemini registers all six official redirect URIs in one client", () => {
  withRegistration((register) => assert.ok(register(geminiCallbacks)));
});

test("Gemini callback rules reject unsupported hosts and URI formats", () => {
  withRegistration((register) => {
    for (const invalid of [
      "https://example.test/r/synthetic",
      "http://oauth-redirect-sandbox.googleusercontent.com/r/synthetic",
      "https://oauth-redirect-test.googleusercontent.com/unrelated/synthetic",
      "https://oauth-redirect.googleusercontent.com:8443/r/synthetic",
      "https://oauth-redirect.googleusercontent.com/r/synthetic?unexpected=1",
    ]) assert.throws(() => register([...geminiCallbacks, invalid]));
  });
});

test("existing ChatGPT and loopback OAuth callbacks still register", () => {
  withRegistration((register) => assert.ok(register([
    "https://chatgpt.com/synthetic",
    "http://localhost:12345/synthetic",
    "http://127.0.0.1:12345/synthetic",
  ])));
});
