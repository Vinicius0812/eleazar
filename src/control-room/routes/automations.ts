import { statusError } from "../../core/errors.js";
import { json, positiveParameter, readBody } from "../http.js";
import type { RouteContext } from "./context.js";

const root = "/api/control-room/automations";

/** Scheduled read-only analyses: definition, state, explicit run and history. */
export async function routeAutomations({ automations, service, request, response, method, url }: RouteContext): Promise<boolean> {
  if (url.pathname !== root && !url.pathname.startsWith(`${root}/`)) return false;
  if (method !== "GET" && method !== "POST") return false;
  const match = /^\/([^/]+)(?:\/(activate|pause|run|runs))?$/.exec(url.pathname.slice(root.length));
  if (url.pathname !== root && !match) return false;
  if (!automations) throw new Error("Automações não configuradas neste host local.");
  if (!match) {
    if (method === "POST") return json(response, 201, automations.create(await readBody(request, 131_072)));
    const projectId = url.searchParams.get("projectId");
    if (url.searchParams.getAll("projectId").length > 1) throw new Error("Informe somente um projeto.");
    if (projectId !== null && !service.getProject(projectId)) throw statusError("Projeto não encontrado.", 404);
    return json(response, 200, automations.list(projectId ?? undefined));
  }
  const id = decodeURIComponent(match[1]!);
  const action = match[2];
  if (method === "GET") {
    if (action === undefined) return json(response, 200, automations.get(id));
    if (action !== "runs") return false;
    return json(response, 200, automations.runs(id, positiveParameter(url, "limit", 100), url.searchParams.get("before") ?? undefined));
  }
  if (action === "runs") return false;
  const body = await readBody(request, 131_072);
  if (action === undefined) {
    const { revision, ...changes } = body;
    if (typeof revision !== "number" || !Number.isInteger(revision)) throw new Error("Informe a revisão da automação que está editando.");
    return json(response, 200, automations.update(id, changes, revision));
  }
  // Nothing about a run can be changed at the moment it is asked for.
  if (Object.keys(body).length) throw new Error("Esta ação não aceita campos.");
  if (action === "run") return json(response, 202, automations.runNow(id));
  return json(response, 200, action === "activate" ? automations.activate(id) : automations.pause(id));
}
