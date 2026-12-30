import { parseBudgetSettings } from "../../core/consumption-budget.js";
import { taskKinds } from "../../core/contracts.js";
import { statusError } from "../../core/errors.js";
import { parseRoutingSettings, routingSettings } from "../../core/routing-intelligence.js";
import { maxRoutingDecisions } from "../../core/routing-intelligence-types.js";
import { usageHistory, type UsageHistoryFilter } from "../../core/usage-history.js";
import { json, readBody } from "../http.js";
import type { RouteContext } from "./context.js";

/** Executions and reported usage of tasks and coordinations. It only reads what is already recorded. */
export function routeUsageHistory({ service, response, method, url }: RouteContext): boolean {
  if (method !== "GET" || url.pathname !== "/api/control-room/usage-history") return false;
  const filter: Record<string, unknown> = {};
  for (const [name, value] of url.searchParams) {
    if (!["period", "projectId", "areaId", "provider", "model", "group", "limit"].includes(name) || !value || Object.hasOwn(filter, name)) throw new Error("Filtro do histórico inválido.");
    filter[name] = name === "limit" ? Number(value) : value;
  }
  // `usageHistory` checks every value, including that the Area belongs to the project.
  const history = usageHistory(service.store, filter as UsageHistoryFilter);
  response.setHeader("cache-control", "no-store");
  return json(response, 200, history);
}

/** Stage of the consumption readings and the local budgets. The stage only changes through `eleazar consumption`. */
export async function routeConsumption({ service, automations, executor, request, response, method, url }: RouteContext): Promise<boolean> {
  const { store } = service;
  const saves = url.pathname === "/api/control-room/consumption/budget" && method === "POST";
  if (!saves && !(url.pathname === "/api/control-room/consumption" && method === "GET")) return false;
  if (!store.consumptionView || !store.saveBudgetSettings) throw statusError("Consumo não configurado neste host.", 409);
  if (saves) {
    const body = await readBody(request, 65_536);
    if (Object.keys(body).length !== 1 || !Object.hasOwn(body, "budget")) throw new Error("Informe somente o campo budget.");
    const budget = parseBudgetSettings(body.budget);
    // A budget already saved may outlive what it named; only a new one must point at something that exists.
    const saved = new Set(store.consumptionView().budget.rules.map(({ scope, target }) => `${scope}:${target}`));
    for (const { scope, target } of budget.rules) {
      if (target === null || saved.has(`${scope}:${target}`)) continue;
      const exists = scope === "project" ? service.getProject(target) !== null : scope === "provider" ? !executor || executor.registry.get(target) !== null
        : automations?.list().some(({ id }) => id === target) === true;
      if (!exists) throw statusError("O alvo de um dos orçamentos não existe mais.", 404);
    }
    store.saveBudgetSettings(budget);
  }
  response.setHeader("cache-control", "no-store");
  return json(response, 200, store.consumptionView());
}

/** Settings, ranking and audit of the choices made by Automatico, plus the operator's rating of an execution. */
export async function routeRoutingIntelligence({ service, executor, areas, request, response, method, url }: RouteContext): Promise<boolean> {
  const rated = /^\/api\/control-room\/executions\/([^/]+)\/feedback$/.exec(url.pathname);
  if (rated?.[1] && method === "POST") {
    const body = await readBody(request, 1_024);
    if (Object.keys(body).length !== 1 || !Object.hasOwn(body, "rating")) throw new Error("Informe somente o campo rating.");
    return json(response, 200, { feedback: service.rateExecution(decodeURIComponent(rated[1]), body.rating) });
  }
  const view = /^\/api\/control-room\/routing\/(settings|ranking|decisions)$/.exec(url.pathname)?.[1];
  if (!view || (method !== "GET" && !(view === "settings" && method === "POST"))) return false;
  const accepted = { settings: ["projectId"], ranking: ["projectId", "areaId", "kind"], decisions: ["projectId", "areaId", "kind", "limit"] }[view as "settings" | "ranking" | "decisions"];
  const filter: Record<string, string | undefined> = {};
  for (const [name, value] of url.searchParams) {
    if (!accepted.includes(name) || !value || Object.hasOwn(filter, name)) throw new Error("Filtro do roteamento inválido.");
    filter[name] = value;
  }
  const { projectId, areaId } = filter;
  const kind = taskKinds.find((item) => item === filter.kind);
  if (filter.kind !== undefined && !kind) throw new Error("Finalidade inválida.");
  if (projectId !== undefined && !service.getProject(projectId)) throw statusError("Projeto não encontrado.", 404);
  if (areaId !== undefined) areas.require(projectId ?? "", areaId);
  response.setHeader("cache-control", "no-store");
  if (view === "settings") {
    if (method === "POST") {
      const body = await readBody(request, 4_096);
      if (Object.keys(body).length !== 1 || !Object.hasOwn(body, "settings")) throw new Error("Informe somente o campo settings.");
      service.store.saveRoutingSettings(projectId ?? null, body.settings === null ? null : parseRoutingSettings(body.settings));
    }
    return json(response, 200, routingSettings(service.store, projectId ?? null));
  }
  if (view === "ranking") {
    if (!executor) throw new Error("Executor nao configurado.");
    if (!projectId || !kind) throw new Error("Informe o projeto e a finalidade.");
    return json(response, 200, await executor.previewRouting({ projectId, areaId: areaId ?? null, kind }));
  }
  const limit = filter.limit === undefined ? 20 : Number(filter.limit);
  if (!Number.isInteger(limit) || limit < 1 || limit > maxRoutingDecisions) throw new Error(`Informe um limite entre 1 e ${maxRoutingDecisions}.`);
  return json(response, 200, { items: service.store.listRoutingDecisions({ ...(projectId ? { projectId } : {}), ...(areaId ? { areaId } : {}), ...(kind ? { kind } : {}), limit }) });
}
