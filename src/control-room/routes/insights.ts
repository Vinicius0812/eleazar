import { parseBudgetSettings } from "../../core/consumption-budget.js";
import { centerDimensions, type CenterFilter } from "../../core/consumption-center-types.js";
import { consumptionCenter } from "../../core/consumption-center.js";
import { consumptionCsv, consumptionExport, consumptionJson, exportFormats } from "../../core/consumption-export.js";
import { parseCharge, parsePrice } from "../../core/consumption-insights.js";
import { taskKinds } from "../../core/contracts.js";
import { statusError } from "../../core/errors.js";
import { parseRoutingSettings, routingSettings } from "../../core/routing-intelligence.js";
import { maxRoutingDecisions } from "../../core/routing-intelligence-types.js";
import { parseRoutingSimulation } from "../../core/routing-simulation.js";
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

/** Totals, timeline, comparison and groupings of the consumption center, on the page or in a file. Read only. */
export function routeConsumptionCenter({ service: { store }, response, method, url }: RouteContext): boolean {
  const kind = /^\/api\/control-room\/consumption\/(center|export)$/.exec(url.pathname)?.[1];
  if (method !== "GET" || !kind) return false;
  const { readConsumptionFacts, consumptionNames, consumptionPlan } = store;
  if (!readConsumptionFacts || !consumptionNames) throw statusError("Consumo não configurado neste host.", 409);
  const accepted: readonly string[] = ["period", "from", "to", "groupBy", ...centerDimensions, ...(kind === "export" ? ["format"] : [])];
  const filter: Record<string, string> = {};
  for (const [name, value] of url.searchParams) {
    if (!accepted.includes(name) || !value || Object.hasOwn(filter, name)) throw statusError("Filtro de consumo inválido.", 400);
    filter[name] = value;
  }
  // `consumptionCenter` checks every value. What was removed keeps its consumption, so an unknown id is not an error.
  const source: Parameters<typeof consumptionCenter>[0] = {
    readConsumptionFacts: (range) => readConsumptionFacts.call(store, range), consumptionNames: (dimension, ids) => consumptionNames.call(store, dimension, ids),
    getProject: (id) => store.getProject(id), getArea: (id) => store.getArea(id), getAgentProfile: (id) => store.getAgentProfile(id),
    ...(consumptionPlan ? { consumptionPlan: (now?: Date) => consumptionPlan.call(store, now) } : {})
  };
  response.setHeader("cache-control", "no-store");
  if (kind === "center") return json(response, 200, consumptionCenter(source, filter as CenterFilter));

  const { format: requested, ...selection } = filter;
  const format = exportFormats.find((item) => item === requested);
  if (!format) throw statusError("Escolha o formato da exportação: csv ou json.", 400);
  const data = consumptionExport(source, selection as CenterFilter);
  const body = format === "csv" ? consumptionCsv(data) : consumptionJson(data);
  response.writeHead(200, { "content-type": format === "csv" ? "text/csv; charset=utf-8" : "application/json; charset=utf-8", "x-content-type-options": "nosniff",
    "content-disposition": `attachment; filename="eleazar-consumo.${format}"` });
  response.end(body);
  return true;
}

/** Prices and real charges typed by the operator. They only feed the consumption center, never a budget, the router or a call. */
export async function routeConsumptionPlan({ service: { store }, request, response, method, url }: RouteContext): Promise<boolean> {
  const kind = /^\/api\/control-room\/consumption\/(prices|charges)$/.exec(url.pathname)?.[1];
  if (!kind || method !== "POST") return false;
  if (!store.saveConsumptionPrice || !store.saveConsumptionCharge || !store.removeConsumptionCharge) throw statusError("Custos não configurados neste host.", 409);
  const body = await readBody(request, 4_096);
  const only = (name: string) => Object.keys(body).length === 1 && Object.hasOwn(body, name);
  response.setHeader("cache-control", "no-store");
  if (kind === "prices") {
    if (!only("price")) throw statusError("Informe somente o campo price.", 400);
    return json(response, 201, { price: store.saveConsumptionPrice(parsePrice(body.price)) });
  }
  if (only("remove")) {
    if (typeof body.remove !== "number" || !Number.isSafeInteger(body.remove)) throw statusError("Cobrança inválida.", 400);
    if (!store.removeConsumptionCharge(body.remove)) throw statusError("Cobrança não encontrada.", 404);
    return json(response, 200, { removed: body.remove });
  }
  if (!only("charge")) throw statusError("Informe somente o campo charge ou remove.", 400);
  return json(response, 201, { charge: store.saveConsumptionCharge(parseCharge(body.charge)) });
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
  const view = /^\/api\/control-room\/routing\/(settings|ranking|decisions|simulation)$/.exec(url.pathname)?.[1];
  if (!view || (view === "simulation" ? method !== "POST" : method !== "GET" && !(view === "settings" && method === "POST"))) return false;
  const accepted = { settings: ["projectId", "kind"], ranking: ["projectId", "areaId", "kind"], simulation: ["projectId", "areaId", "kind"],
    decisions: ["projectId", "areaId", "kind", "limit"] }[view as "settings" | "ranking" | "decisions" | "simulation"];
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
    if (kind === "unknown") throw new Error("Uma tarefa sem finalidade reconhecida não é comparada, então não tem configuração própria.");
    if (method === "POST") {
      const body = await readBody(request, 4_096);
      if (Object.keys(body).length !== 1 || !Object.hasOwn(body, "settings")) throw new Error("Informe somente o campo settings.");
      service.store.saveRoutingSettings(projectId ?? null, body.settings === null ? null : parseRoutingSettings(body.settings), kind ?? null);
    }
    return json(response, 200, routingSettings(service.store, projectId ?? null, kind ?? null));
  }
  if (view === "ranking" || view === "simulation") {
    if (!executor) throw new Error("Executor nao configurado.");
    if (!projectId || !kind) throw new Error("Informe o projeto e a finalidade.");
    // A POST only because of the body: it reads, and changes nothing.
    if (view === "simulation") return json(response, 200, await executor.simulateRouting({ projectId, areaId: areaId ?? null, kind }, parseRoutingSimulation(await readBody(request, 32_768), executor.registry.ids())));
    return json(response, 200, await executor.previewRouting({ projectId, areaId: areaId ?? null, kind }));
  }
  const limit = filter.limit === undefined ? 20 : Number(filter.limit);
  if (!Number.isInteger(limit) || limit < 1 || limit > maxRoutingDecisions) throw new Error(`Informe um limite entre 1 e ${maxRoutingDecisions}.`);
  return json(response, 200, { items: service.store.listRoutingDecisions({ ...(projectId ? { projectId } : {}), ...(areaId ? { areaId } : {}), ...(kind ? { kind } : {}), limit }) });
}
