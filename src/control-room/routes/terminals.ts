import { terminalEvents } from "../event-sources.js";
import { streamEvents } from "../event-stream.js";
import { json, readBody, stringField } from "../http.js";
import type { RouteContext } from "./context.js";

/** Bash in one of the project's folders, opened and driven only by the local operator. */
export async function routeTerminals({ terminals, request, response, method, url }: RouteContext): Promise<boolean> {
  const projectMatch = /^\/api\/control-room\/projects\/([^/]+)\/terminals$/.exec(url.pathname);
  if (projectMatch?.[1] && (method === "GET" || method === "POST")) {
    if (!terminals) throw new Error("Terminal nao configurado neste host local.");
    const projectId = decodeURIComponent(projectMatch[1]);
    if (method === "GET") return json(response, 200, terminals.list(projectId));
    return json(response, 201, terminals.open(projectId, stringField(await readBody(request), "directoryId")));
  }
  const match = /^\/api\/control-room\/terminals\/([^/]+)\/(events|input|close)$/.exec(url.pathname);
  if (!match?.[1] || !match[2]) return false;
  if (!terminals) throw new Error("Terminal nao configurado neste host local.");
  const sessionId = decodeURIComponent(match[1]);
  if (method === "GET" && match[2] === "events") {
    streamEvents(request, response, terminalEvents(terminals, sessionId));
    return true;
  }
  if (method === "POST" && match[2] === "input") {
    const body = await readBody(request);
    const command = typeof body.command === "string" ? body.command : "";
    if (!command.trim()) throw new Error("Campo obrigatorio: command");
    terminals.write(sessionId, command);
    return json(response, 202, terminals.get(sessionId));
  }
  if (method === "POST" && match[2] === "close") {
    await readBody(request);
    return json(response, 200, await terminals.close(sessionId));
  }
  return false;
}
