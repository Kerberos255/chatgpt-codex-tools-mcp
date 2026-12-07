import { randomUUID } from "node:crypto";

export const requestIdHeader = "x-ctm-request-id";
export function requestId(value?: string): string {
  return value && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(value) ? value : randomUUID();
}

export class ToolInputError extends Error {}

const knownCodes = new Set(["ECONNRESET", "ECONNREFUSED", "EPIPE", "ETIMEDOUT", "ENOTFOUND",
  "EHOSTUNREACH", "ENETUNREACH", "EACCES", "EPERM", "ENOENT", "ABORT_ERR", "ERR_STREAM_PREMATURE_CLOSE"]);

export function diagnosticCode(error: unknown): string {
  if (error instanceof ToolInputError) return "NON_RETRYABLE";
  const code = (error as { code?: unknown } | null)?.code;
  return typeof code === "string" && knownCodes.has(code) ? code : "UNKNOWN";
}
