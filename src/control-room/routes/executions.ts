import { statusError } from "../../core/errors.js";
import { executionEvents } from "../event-sources.js";
import { streamEvents } from "../event-stream.js";
import { json, positiveParameter, readBody, stringField } from "../http.js";
import type { RouteContext } from "./context.js";

/** Executions in one page of GET /executions. */
const defaultHistoryPage = 50;
const maxHistoryPage = 200;

/** The panel's snapshot, the paged history and one execution: detail, live events, permissions and cancellation. */
export async function routeExecutions({ service, executor, request, response, method, url }: RouteContext): Promise<boolean> {
  if (method === "GET" && url.pathname === "/api/control-room/snapshot") return json(response, 200, service.snapshot(true));
  if (method === "GET" && url.pathname === "/api/control-room/executions") {
    const taskId = url.searchParams.get("taskId");
    const before = positiveParameter(url, "before");
    return json(response, 200, service.store.listExecutionHistory({ ...(taskId ? { taskId } : {}), ...(before === undefined ? {} : { before }),
      limit: positiveParameter(url, "limit", maxHistoryPage) ?? defaultHistoryPage }));
  }
  const eventsMatch = /^\/api\/control-room\/executions\/([^/]+)\/events$/.exec(url.pathname);
  if (method === "GET" && eventsMatch?.[1]) {
    streamEvents(request, response, executionEvents(service, decodeURIComponent(eventsMatch[1])));
    return true;
  }
  const cancelMatch = /^\/api\/control-room\/executions\/([^/]+)\/cancel$/.exec(url.pathname);
  if (method === "POST" && cancelMatch?.[1]) {
    if (!executor) throw new Error("Executor nao configurado.");
    await readBody(request);
    const executionId = decodeURIComponent(cancelMatch[1]);
    executor.cancel(executionId);
    return json(response, 200, service.executionDetail(executionId)?.execution);
  }
  const permissionMatch = /^\/api\/control-room\/executions\/([^/]+)\/permissions\/([^/]+)$/.exec(url.pathname);
  if (method === "POST" && permissionMatch?.[1] && permissionMatch[2]) {
    if (!executor) throw new Error("Executor nao configurado.");
    const body = await readBody(request);
    const executionId = decodeURIComponent(permissionMatch[1]);
    const permissionId = decodeURIComponent(permissionMatch[2]);
    executor.respondPermission(executionId, permissionId, stringField(body, "optionId"));
    return json(response, 200, service.store.getExecutionPermission(permissionId));
  }
  const executionMatch = /^\/api\/control-room\/executions\/([^/]+)$/.exec(url.pathname);
  if (method !== "GET" || !executionMatch?.[1]) return false;
  const detail = service.executionDetail(decodeURIComponent(executionMatch[1]));
  if (!detail) throw statusError("Execucao nao encontrada.", 404);
  return json(response, 200, detail);
}
