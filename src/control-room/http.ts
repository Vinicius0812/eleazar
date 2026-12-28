import type { IncomingMessage, ServerResponse } from "node:http";

import { statusError } from "../core/errors.js";

export type JsonBody = Record<string, unknown>;

/** Answers the request. Returns true, so a route handler can end with `return json(...)`. */
export function json(response: ServerResponse, status: number, body: unknown): true {
  response.writeHead(status, { "content-type": "application/json; charset=utf-8" });
  response.end(JSON.stringify(body));
  return true;
}

/** Status and text of a failure. A database constraint is a conflict, and its SQL never reaches the operator. */
export function errorReply(error: unknown): { status: number; message: string } {
  if (!(error instanceof Error)) return { status: 400, message: "Erro interno." };
  const { statusCode, code } = error as Error & { statusCode?: number; code?: unknown };
  if (statusCode === undefined && typeof code === "string" && code.startsWith("SQLITE_CONSTRAINT")) {
    return { status: 409, message: "O pedido conflita com um registro existente. Atualize a tela e confira os dados." };
  }
  return { status: statusCode ?? 400, message: error.message };
}

/** Reads a JSON object of at most `limit` bytes; a larger body is refused with 413. */
export async function readBody(request: IncomingMessage, limit = 1_000_000): Promise<JsonBody> {
  const text = new TextDecoder().decode(await readBytes(request, limit));
  try {
    const parsed: unknown = JSON.parse(text || "{}");
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error();
    return parsed as JsonBody;
  } catch { throw new Error("Corpo JSON invalido."); }
}

/**
 * Past the limit nothing else is kept, but the rest is still received and discarded: closing the
 * connection there would reset it before the client could read the 413.
 */
function readBytes(request: IncomingMessage, limit: number): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    let chunks: Buffer[] = [];
    let size = 0;
    request.on("data", (chunk: Buffer | string) => {
      if (size > limit) return;
      const bytes = typeof chunk === "string" ? Buffer.from(chunk) : chunk;
      size += bytes.byteLength;
      if (size <= limit) { chunks.push(bytes); return; }
      chunks = [];
      reject(statusError(`Corpo da requisicao excede ${formatBytes(limit)}.`, 413));
    });
    request.on("end", () => resolve(Buffer.concat(chunks)));
    request.on("error", reject);
    request.on("close", () => reject(new Error("A requisicao foi interrompida.")));
  });
}

function formatBytes(bytes: number): string {
  const [value, unit] = bytes >= 1_000_000 ? [bytes / 1_000_000, "MB"] : bytes >= 1_000 ? [bytes / 1_000, "KB"] : [bytes, "bytes"];
  return `${value.toLocaleString("pt-BR", { maximumFractionDigits: 1 })} ${unit}`;
}

/** A positive integer from the query string; undefined when absent. Repeated, empty or out of range values are refused. */
export function positiveParameter(url: URL, name: string, max = Number.MAX_SAFE_INTEGER): number | undefined {
  const values = url.searchParams.getAll(name);
  if (!values.length) return undefined;
  const value = Number(values[0]);
  if (values.length > 1 || !/^\d+$/.test(values[0]!) || !Number.isSafeInteger(value) || value < 1 || value > max) throw new Error(`Parâmetro inválido: ${name}`);
  return value;
}

export function optionalString(body: JsonBody, name: string): string | undefined {
  const value = body[name];
  return typeof value === "string" ? value.trim() : undefined;
}
export function stringField(body: JsonBody, name: string): string {
  const value = optionalString(body, name);
  if (!value) throw new Error(`Campo obrigatorio: ${name}`);
  return value;
}
export function arrayOfStrings(value: unknown, name: string): string[] {
  if (!Array.isArray(value) || !value.every((item) => typeof item === "string")) throw new Error(`Campo obrigatorio: ${name}`);
  return value;
}
export function optionalArrayOfStrings(value: unknown, name: string): string[] | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value) || !value.length || !value.every((item) => typeof item === "string" && item.trim())) throw new Error(`Campo invalido: ${name}`);
  return value.map((item: string) => item.trim());
}
