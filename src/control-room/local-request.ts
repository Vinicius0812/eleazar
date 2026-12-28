import type { IncomingMessage, ServerResponse } from "node:http";

import { statusError } from "../core/errors.js";

const uiOrigins = new Set([
  "http://127.0.0.1:5173", "http://localhost:5173",
  "http://127.0.0.1:4173", "http://localhost:4173"
]);

export function assertSafeLocalRequest(request: IncomingMessage): void {
  const host = loopbackHost(request.headers.host);
  if (!isLoopbackAddress(request.socket.remoteAddress) || !host) {
    throw statusError("A API local exige origem de rede e Host loopback.", 403);
  }
  const origin = request.headers.origin;
  const sameOrigin = origin === host.origin && Number(host.port || "80") === request.socket.localPort;
  if (origin !== undefined && !sameOrigin && !uiOrigins.has(origin)) {
    throw statusError("Origin nao autorizada para a API local.", 403);
  }
}

/** Live group requests must come from the direct loopback browser UI, never a forwarded UI. */
export function isDirectGroupUi(request: IncomingMessage): boolean {
  const origin = request.headers.origin;
  const host = loopbackHost(request.headers.host);
  if (!origin || !uiOrigins.has(origin) || !host || Number(host.port || "80") !== request.socket.localPort ||
      !isLoopbackAddress(request.socket.localAddress) || request.headers["sec-fetch-mode"] !== "cors" ||
      request.headers["sec-fetch-site"] !== "same-site") return false;
  return !Object.keys(request.headers).some((name) => name === "forwarded" || name === "via" || name.startsWith("x-forwarded-"));
}

export function assertJsonMutation(request: IncomingMessage): void {
  const mediaType = request.headers["content-type"]?.split(";", 1)[0]?.trim().toLowerCase();
  if (mediaType !== "application/json") throw statusError("Mutacoes locais exigem Content-Type application/json.", 415);
}

export function setLocalCors(response: ServerResponse, origin: string | undefined): void {
  response.setHeader("vary", "Origin");
  if (origin) response.setHeader("access-control-allow-origin", origin);
}

function loopbackHost(host: string | undefined): URL | undefined {
  if (!host || !/^(?:localhost|127\.0\.0\.1|\[::1\])(?::\d{1,5})?$/i.test(host)) return undefined;
  try { return new URL(`http://${host}`); } catch { return undefined; }
}
function isLoopbackAddress(address: string | undefined): boolean {
  return address === "127.0.0.1" || address === "::1" || address === "::ffff:127.0.0.1";
}
