import type { RequestHandler } from "express";

export interface HttpGuardPolicy {
  checkHost: boolean;
  allowedHosts: string[];
  allowedOrigins: string[];
}

function normalizeHost(value: string): string {
  if (!value || !/^(?:[a-z0-9.-]+|\[[0-9a-f:.]+\])(?::[0-9]{1,5})?$/i.test(value)) {
    throw new Error("HTTP allowed hosts must be explicit host[:port] values.");
  }
  const url = new URL(`http://${value}`);
  if (!url.hostname || url.username || url.password || url.pathname !== "/") throw new Error("Invalid HTTP host.");
  return value.toLowerCase();
}

function normalizeOrigin(value: string): string {
  const url = new URL(value);
  if (!["http:", "https:"].includes(url.protocol) || url.username || url.password ||
      url.pathname !== "/" || url.search || url.hash) {
    throw new Error("HTTP allowed origins must be explicit HTTP(S) origins.");
  }
  return url.origin;
}

export function createHttpGuard(policy: HttpGuardPolicy): RequestHandler {
  const hosts = new Set(policy.allowedHosts.map(normalizeHost));
  const origins = new Set(policy.allowedOrigins.map(normalizeOrigin));
  if (policy.checkHost && !hosts.size) throw new Error("HTTP guard requires at least one allowed host.");

  return (req, res, next) => {
    let hostCount = 0;
    let originCount = 0;
    for (let i = 0; i < req.rawHeaders.length; i += 2) {
      const name = req.rawHeaders[i].toLowerCase();
      if (name === "host") hostCount++;
      if (name === "origin") originCount++;
    }
    const host = req.headers.host;
    if (policy.checkHost && (hostCount !== 1 || typeof host !== "string" || !hosts.has(host.toLowerCase()))) {
      res.status(403).json({ error: "HTTP Host is not allowed." });
      return;
    }
    // Native HTTP clients may omit Origin. Any supplied Origin must be a
    // single, explicitly trusted, serialized origin, even with Host checks off.
    const origin = req.headers.origin;
    if (originCount > 1 || ((originCount > 0 || origin !== undefined) &&
        (typeof origin !== "string" || !origins.has(origin)))) {
      res.status(403).json({ error: "HTTP Origin is not allowed." });
      return;
    }
    next();
  };
}
