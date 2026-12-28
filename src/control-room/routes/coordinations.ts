import type { CoordinationIndexState } from "../../core/coordination.js";
import { statusError } from "../../core/errors.js";
import { json, readBody } from "../http.js";
import { isDirectGroupUi } from "../local-request.js";
import type { RouteContext } from "./context.js";

const notConfigured = () => statusError("Coordenação de modelos não configurada neste host local.", 404);

/** Multi-agent plans of a conversation. Anything that may reach a provider requires the direct local UI. */
export async function routeCoordinations({ coordinations, areas, request, response, method, url }: RouteContext): Promise<boolean> {
  const { pathname, searchParams } = url;
  // The orchestration panel: one read-only index instead of one request per conversation.
  if (method === "GET" && pathname === "/api/control-room/coordinations") {
    if (!coordinations) throw notConfigured();
    for (const name of ["state", "projectId", "areaId", "limit"]) {
      if (searchParams.getAll(name).length > 1 || searchParams.get(name) === "") throw new Error("Filtro de coordenações inválido.");
    }
    const projectId = searchParams.get("projectId");
    const areaId = searchParams.get("areaId");
    const limit = searchParams.get("limit");
    if (areaId !== null) areas.require(projectId ?? "", areaId);
    response.setHeader("cache-control", "no-store");
    return json(response, 200, coordinations.index({ state: (searchParams.get("state") ?? "active") as CoordinationIndexState,
      ...(projectId === null ? {} : { projectId }), ...(areaId === null ? {} : { areaId }), ...(limit === null ? {} : { limit: Number(limit) }) }));
  }
  const areaReviews = /^\/api\/control-room\/projects\/([^/]+)\/areas\/([^/]+)\/reviews$/.exec(pathname);
  if (method === "GET" && areaReviews?.[1] && areaReviews[2]) {
    return json(response, 200, coordinations?.areaReviews(decodeURIComponent(areaReviews[1]), decodeURIComponent(areaReviews[2])) ?? []);
  }
  const match = /^\/api\/control-room\/conversations\/([^/]+)\/coordinations(?:\/([^/]+)\/(plan|approve|cancel|decision|memories))?$/.exec(pathname);
  if (!match?.[1]) return false;
  if (!coordinations) throw notConfigured();
  const conversationId = decodeURIComponent(match[1]);
  const id = match[2] === undefined ? undefined : decodeURIComponent(match[2]);
  if (method === "GET" && id === undefined) return json(response, 200, coordinations.list(conversationId));
  if (method !== "POST") return json(response, 404, { error: "Rota nao encontrada." });
  const body = await readBody(request, 300_000);
  const direct = isDirectGroupUi(request);
  if (id === undefined) return json(response, 202, await coordinations.create(conversationId, body, direct));
  if (match[3] === "plan") return json(response, 200, await coordinations.save(conversationId, id, body, direct));
  if (match[3] === "approve") return json(response, 202, await coordinations.approve(conversationId, id, body, direct));
  if (match[3] === "decision") return json(response, 200, coordinations.decide(conversationId, id, body, direct));
  if (match[3] === "memories") return json(response, 200, coordinations.suggestMemories(conversationId, id, body, direct));
  return json(response, 200, coordinations.cancel(conversationId, id, body.subtaskId));
}
