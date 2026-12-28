import { autonomySettings, parseAutonomy } from "../../core/autonomy.js";
import { statusError } from "../../core/errors.js";
import { parsePurposeDefaults } from "../../core/purpose-defaults.js";
import { json, readBody } from "../http.js";
import type { RouteContext } from "./context.js";

/** Autonomy profiles, default providers by purpose and execution limits. */
export async function routeSettings({ service, executor, areas, request, response, method, url }: RouteContext): Promise<boolean> {
  if (method !== "GET" && method !== "POST") return false;
  if (url.pathname === "/api/control-room/autonomy") {
    const projectId = url.searchParams.get("projectId");
    const areaId = url.searchParams.get("areaId");
    if (url.searchParams.getAll("projectId").length > 1) throw new Error("Informe somente um projeto.");
    if (url.searchParams.getAll("areaId").length > 1 || areaId !== null && projectId === null) throw new Error("Informe uma Área e seu projeto.");
    if (projectId !== null && !service.getProject(projectId)) throw statusError("Projeto não encontrado.", 404);
    if (areaId !== null) areas.require(projectId!, areaId);
    if (method === "POST") {
      const body = await readBody(request);
      if (Object.keys(body).length !== 1 || !Object.hasOwn(body, "policy")) throw new Error("Informe somente o campo policy.");
      const policy = body.policy === null ? null : parseAutonomy(body.policy);
      if (areaId !== null) service.store.saveAreaAutonomy(areaId, policy);
      else service.store.saveAutonomy(projectId, policy);
    }
    return json(response, 200, autonomySettings(service.store, projectId, areaId ?? undefined));
  }
  if (url.pathname === "/api/control-room/purpose-defaults") {
    const projectId = url.searchParams.get("projectId");
    if (projectId !== null && !service.getProject(projectId)) throw statusError("Projeto não encontrado.", 404);
    if (method === "POST") {
      const body = await readBody(request, 16_384);
      service.store.savePurposeDefaults(projectId, parsePurposeDefaults(body.defaults, executor?.registry));
    }
    return json(response, 200, { global: service.store.getPurposeDefaults(null), project: projectId ? service.store.getPurposeDefaults(projectId) : {} });
  }
  if (url.pathname === "/api/control-room/execution-limits") {
    if (!executor) throw new Error("Executor nao configurado.");
    if (method === "GET") return json(response, 200, executor.executionLimits());
    const body = await readBody(request);
    return json(response, 200, executor.setExecutionLimits(body.global, body.providers));
  }
  return false;
}
