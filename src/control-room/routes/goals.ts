import { statusError } from "../../core/errors.js";
import { goalPermissionCatalog } from "../../core/goal-permissions.js";
import { goalStatuses,type GoalFilter, type GoalStatus } from "../../core/goal-types.js";
import { json, positiveParameter, readBody, type JsonBody } from "../http.js";
import type { RouteContext } from "./context.js";

const root = "/api/control-room/goals";
const bodyLimit = 131_072;

/** Registration of goals. No address here plans, approves, runs, completes or reserves anything: see `goal-plans.ts` and `goal-execution.ts`. */
export async function routeGoals({ goals, request, response, method, url }: RouteContext): Promise<boolean> {
  if (url.pathname !== root && !url.pathname.startsWith(`${root}/`)) return false;
  if (method !== "GET" && method !== "POST") return false;
  const match = /^\/([^/]+)(?:\/(cancel|archive|history|permissions))?$/.exec(url.pathname.slice(root.length));
  if (url.pathname !== root && !match) return false;
  const action = match?.[2];
  if (match && action && (method === "GET") !== (action === "history")) return false;
  if (!goals) throw new Error("Metas não configuradas neste host local.");
  if (!match) {
    if (method === "POST") return json(response, 201, goals.create(await readBody(request, bodyLimit)));
    return json(response, 200, goals.list(filterOf(url)));
  }
  if (method === "POST" && url.pathname === `${root}/validate`) return json(response, 200, goals.validate(await readBody(request, bodyLimit)));
  if (method === "GET" && url.pathname === `${root}/permissions`) return json(response, 200, goalPermissionCatalog);
  const id = decodeURIComponent(match[1]!);
  if (method === "GET") return json(response, 200, action === "history" ? goals.history(id) : goals.details(id));

  const { expectedRevision, ...fields } = await readBody(request, bodyLimit);
  if (typeof expectedRevision !== "number" || !Number.isSafeInteger(expectedRevision) || expectedRevision < 1) {
    throw statusError("Informe em expectedRevision a revisão da meta que está vendo.", 400);
  }
  if (action === undefined) return json(response, 200, goals.update(id, fields, expectedRevision));
  assertOnly(fields, action === "cancel" ? ["reason"] : action === "permissions" ? ["permissions"] : []);
  if (action === "permissions") return json(response, 200, goals.choosePermissions(id, fields.permissions, expectedRevision));
  return json(response, 200, action === "cancel" ? goals.cancel(id, expectedRevision, fields.reason) : goals.archive(id, expectedRevision));
}

function assertOnly(fields: JsonBody, allowed: readonly string[]): void {
  if (Object.keys(fields).some((name) => !allowed.includes(name))) throw statusError("Esta ação não aceita outros campos.", 400);
}

function filterOf(url: URL): GoalFilter {
  const allowed = ["projectId", "status", "archived", "limit"];
  if ([...url.searchParams.keys()].some((name) => !allowed.includes(name))) throw statusError("Filtro de metas desconhecido.", 400);
  const projects = url.searchParams.getAll("projectId");
  const archived = url.searchParams.getAll("archived");
  const statuses = [...new Set(url.searchParams.getAll("status"))];
  if (projects.length > 1 || projects[0] === "") throw statusError("Informe somente um projeto.", 400);
  if (archived.length > 1 || archived.length && archived[0] !== "true" && archived[0] !== "false") throw statusError("Parâmetro inválido: archived", 400);
  if (!statuses.every(isStatus)) throw statusError("Parâmetro inválido: status", 400);
  return {
    limit: positiveParameter(url, "limit", 500) ?? 100, archived: archived[0] === "true",
    ...(projects[0] ? { projectId: projects[0] } : {}), ...(statuses.length ? { statuses } : {})
  };
}

function isStatus(value: string): value is GoalStatus { return (goalStatuses as readonly string[]).includes(value); }
