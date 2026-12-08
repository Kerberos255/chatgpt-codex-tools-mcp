import http from "node:http";
import { diagnosticCode, requestId, requestIdHeader } from "./diagnostics.js";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import express from "express";
import { getOAuthProtectedResourceMetadataUrl, mcpAuthRouter } from "@modelcontextprotocol/sdk/server/auth/router.js";
import { requireBearerAuth } from "@modelcontextprotocol/sdk/server/auth/middleware/bearerAuth.js";
import { TailscaleOwnerOAuthProvider } from "./tailscale-oauth.js";

const projectRoot = process.cwd();
const publicBaseRaw = String(process.env.CTM_TAILSCALE_PUBLIC_BASE_URL || "").trim();
if (!publicBaseRaw) throw new Error("CTM_TAILSCALE_PUBLIC_BASE_URL is required");
const publicBaseUrl = new URL(publicBaseRaw.endsWith("/") ? publicBaseRaw : `${publicBaseRaw}/`);
if (publicBaseUrl.protocol !== "https:") throw new Error("Tailscale public base URL must use HTTPS");

const resourceUrl = new URL("mcp", publicBaseUrl);
const listenHost = process.env.CTM_TAILSCALE_GATEWAY_HOST || "127.0.0.1";
const listenPort = Number(process.env.CTM_TAILSCALE_GATEWAY_PORT || 3334);
const targetHost = process.env.CTM_TAILSCALE_TARGET_HOST || "127.0.0.1";
const targetPort = Number(process.env.CTM_TAILSCALE_TARGET_PORT || 3333);
if (!process.env.CTM_TAILSCALE_OWNER_TOKEN_FILE || !process.env.CTM_TAILSCALE_OAUTH_STATE_FILE) {
  throw new Error("OAuth runtime storage paths are required. Start the gateway via its launcher.");
}
const ownerTokenPath = resolve(projectRoot, process.env.CTM_TAILSCALE_OWNER_TOKEN_FILE);
const statePath = resolve(projectRoot, process.env.CTM_TAILSCALE_OAUTH_STATE_FILE);
const ownerToken = readFileSync(ownerTokenPath, "utf8").trim();
if (ownerToken.length < 24) throw new Error("Tailscale Owner Password file is missing or too short; run the initializer first");

const provider = new TailscaleOwnerOAuthProvider(ownerToken, resourceUrl, statePath);
const app = express();
app.set("trust proxy", "loopback");
app.disable("x-powered-by");

app.use(mcpAuthRouter({
  provider,
  issuerUrl: publicBaseUrl,
  baseUrl: publicBaseUrl,
  resourceServerUrl: resourceUrl,
  scopesSupported: ["mcp", "offline_access"],
  resourceName: "ChatGPT Codex Tools",
}));

app.get("/healthz", (_req, res) => res.json({ ok: true, name: "tailscale-oauth-gateway" }));

const auth = requireBearerAuth({
  verifier: provider,
  requiredScopes: ["mcp"],
  resourceMetadataUrl: getOAuthProtectedResourceMetadataUrl(resourceUrl),
});

app.all("/mcp", auth, (req, res) => {
  const id = requestId();
  const start = Date.now();
  const headers: http.OutgoingHttpHeaders = { ...req.headers };
  for (const name of ["authorization", "connection", "proxy-connection", "keep-alive", "upgrade", "te", "trailer", "transfer-encoding"]) {
    delete headers[name];
  }
  headers[requestIdHeader] = id;
  res.setHeader(requestIdHeader, id);
  headers.host = `${targetHost}:${targetPort}`;

  let upstreamRes: http.IncomingMessage | undefined;
  const upstream = http.request({
    // Local hop only. Never replay MCP POSTs after ambiguous network failures.
    agent: false,
    hostname: targetHost,
    port: targetPort,
    method: req.method,
    path: req.originalUrl,
    headers,
  }, (response) => {
    upstreamRes = response;
    res.statusCode = response.statusCode ?? 502;
    if (response.statusMessage) res.statusMessage = response.statusMessage;
    for (const [name, value] of Object.entries(response.headers)) {
      if (value === undefined || name.toLowerCase() === requestIdHeader) continue;
      if (["connection", "proxy-connection", "keep-alive", "upgrade", "transfer-encoding"].includes(name.toLowerCase())) continue;
      res.setHeader(name, value);
    }
    response.once("error", error => fail("upstream-response", error));
    res.flushHeaders();
    response.pipe(res);
  });

  const destroyUpstream = () => {
    upstreamRes?.destroy();
    upstream.destroy();
  };

  let failed = false;
  function fail(stage: string, error: Error) {
    if (failed || res.destroyed || res.writableFinished || req.aborted) return;
    failed = true;
    console.warn("[mcp-gateway]", { id, stage, code: diagnosticCode(error),
      reusedSocket: upstream.reusedSocket, elapsedMs: Date.now() - start });
    if (res.headersSent) res.destroy();
    else res.status(502).json({ error: "MCP upstream unavailable", requestId: id });
  }
  upstream.once("error", error => fail("upstream-request", error));
  req.on("aborted", destroyUpstream);
  res.on("close", () => {
    if (!res.writableFinished) destroyUpstream();
  });
  req.pipe(upstream);
});

const server = app.listen(listenPort, listenHost, () => {
  console.log(`Tailscale OAuth gateway listening on http://${listenHost}:${listenPort}`);
  console.log(`Public MCP URL: ${resourceUrl.href}`);
  console.log(`Forwarding authenticated MCP traffic to http://${targetHost}:${targetPort}/mcp`);
});
server.requestTimeout = 0;
server.keepAliveTimeout = 75_000;
server.headersTimeout = 80_000;
