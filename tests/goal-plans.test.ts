import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, rm, symlink } from "node:fs/promises";
import type { Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";

import Database from "better-sqlite3";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { GoalPlanner } from "../src/control-room/goal-planner.js";
import { LocalGoalPlanService } from "../src/control-room/goal-plans.js";
import { LocalGoalService } from "../src/control-room/goals.js";
import { createControlRoomApi } from "../src/control-room/local-api.js";
import { ProjectAreas } from "../src/control-room/project-areas.js";
import { taskKinds, type AgentAdapter, type AgentRunRequest, type AgentRunResult } from "../src/core/contracts.js";
import { ControlRoomService } from "../src/core/control-room-service.js";
import type { LocalProject } from "../src/core/control-room.js";
import type { GoalPlanHistory, GoalPlanView, GoalStepDefinition } from "../src/core/goal-plan-types.js";
import { transitionGoal } from "../src/core/goal-state.js";
import type { Goal } from "../src/core/goal-types.js";
import { ProviderRegistry } from "../src/core/provider-registry.js";
import type { RoutingPreview } from "../src/core/routing-intelligence-types.js";
import { currentSchemaVersion } from "../src/persistence/control-room-migrations.js";
import { SqliteControlRoomStore } from "../src/persistence/sqlite-control-room-store.js";
import { descriptorOf } from "./helpers.js";

const start = new Date("2026-01-10T12:00:00.000Z");
const status = (statusCode: number) => expect.objectContaining({ statusCode });

let home: string;
let path: string;
let store: SqliteControlRoomStore;
let service: ControlRoomService;
let goals: LocalGoalService;
let plans: LocalGoalPlanService;
let planner: GoalPlanner;
let project: LocalProject;
let areaId: string;
let now: Date;
let run: ReturnType<typeof vi.fn<(request: AgentRunRequest) => Promise<AgentRunResult>>>;
const servers: Server[] = [];

function connect(): void {
  const adapter: AgentAdapter = {
    provider: "sample-agent", supportedTasks: new Set(taskKinds), run: (request) => run(request),
    health: async () => ({ provider: "sample-agent", available: true, authenticated: true, detail: "teste" }),
    verify: async () => ({ provider: "sample-agent", connected: true, authenticated: true, detail: "teste", models: [{ id: "small", name: "Small" }], defaultModel: "small", checkedAt: start.toISOString() })
  };
  const unknown = { samples: 0, needed: 3, range: null };
  const preview = { selected: { provider: "sample-agent", model: "small" }, reason: "Motivo do motor.", estimate: { suspended: null, alternative: null, quotas: [],
    recommended: { provider: "sample-agent", model: "small", reasons: ["Motivo do motor."], tokens: unknown, duration: unknown } } } as unknown as RoutingPreview;
  service = new ControlRoomService(store);
  goals = new LocalGoalService({ store: store.goals, service, providers: () => ["sample-agent"], now: () => now, onChanged: (id): void => { planner.cancel(id); } });
  planner = new GoalPlanner({ goals, store: store.goals, service, routing: { previewRouting: async () => preview }, consumption: store.consumption, quota: () => null, now: () => now,
    currentPlan: (id) => store.goals.getGoalPlan(id)?.plan ?? null,
    registry: new ProviderRegistry([{ descriptor: descriptorOf("sample-agent", { supportsToolDenial: true, areaExecution: true }), adapter }]) });
  plans = new LocalGoalPlanService({ goals, store: store.goals, service, providers: () => ["sample-agent"], planner, now: () => now });
}

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), "eleazar-planos-"));
  path = join(home, "dados", "control-room.sqlite");
  for (const folder of ["um/src/interno", "extra"]) await mkdir(join(home, folder), { recursive: true });
  now = start;
  store = new SqliteControlRoomStore(path);
  run = vi.fn<(request: AgentRunRequest) => Promise<AgentRunResult>>(async () => answer());
  connect();
  project = service.registerProject({ name: "Um", directories: [{ path: join(home, "um") }, { path: join(home, "extra") }] });
  areaId = new ProjectAreas(service).create(project.id, project.directories[0]!.id, "src", "Código").id;
});
afterEach(async () => {
  for (const server of servers.splice(0)) await new Promise<void>((resolve) => { server.close(() => resolve()); server.closeAllConnections(); });
  store.close();
  await rm(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

function answer(): AgentRunResult {
  const step = { id: "a", title: "Etapa a", description: "Descrição", instructions: "Fazer a", kind: "implementation", areaIds: [], dependsOn: [], goalCriterionIds: ["ok"],
    criteria: [], permissions: { create: false, edit: false, targets: [] }, priority: "normal" };
  return { provider: "sample-agent", status: "success", response: JSON.stringify({ summary: "Resumo", steps: [step] }), durationMs: 5, usage: { total: 300 } };
}
const definition = (change: object = {}) => ({
  title: "Meta", objective: "Objetivo", projectId: project.id, areaIds: [], priority: "normal", criteria: [{ id: "ok", description: "Revisão", kind: "operator_review" }],
  limits: { deadline: "2026-01-11T12:00:00.000Z", maxTokens: 10_000, maxAttempts: 10, maxStepsWithoutProgress: 2 },
  allowedProviders: ["sample-agent"], routingStrategy: "balanced", autonomyProfile: "automatic", ...change
});
function planning(change: object = {}): Goal {
  const draft = goals.create(definition(change));
  return plans.move(draft.id, "planning", { expectedRevision: draft.revision });
}
const step = (id: string, change: Partial<GoalStepDefinition> = {}): GoalStepDefinition => ({
  id, title: `Etapa ${id}`, description: "Descrição", instructions: `Fazer ${id}`, projectId: project.id, areaIds: [], dependsOn: [], goalCriterionIds: ["ok"], criteria: [],
  suggested: null, estimates: { tokens: null, durationMinutes: null }, limits: { maxTokens: 1_000, maxDurationMinutes: 60, maxAttempts: 2 },
  permissions: { create: false, edit: false, targets: [] }, priority: "normal", ...change
});
const writes = (target: string, area: string | null = null, directoryId: string | null = null) =>
  ({ areaIds: area ? [area] : [], permissions: { create: false, edit: true, targets: [{ areaId: area, directoryId, path: target }] } });
const save = (goal: Goal, steps: GoalStepDefinition[], previousVersion: number | null = null, change: object = {}) =>
  plans.save(goal.id, { expectedRevision: goal.revision, previousVersion, plan: { summary: "Resumo", steps }, ...change });
const decision = (view: GoalPlanView, change: object = {}) =>
  ({ expectedRevision: view.goal.revision, planVersion: view.record!.plan.version, definitionVersion: view.goal.definitionVersion, decision: "approved", ...change });
const generation = (goal: Goal, change: object = {}) =>
  ({ requestId: randomUUID(), expectedRevision: goal.revision, confirmExternal: true, ceiling: { maxTokens: 1_000, maxDurationMinutes: 5 }, ...change });
function raw<T>(work: (connection: Database.Database) => T): T {
  const connection = new Database(path);
  try { return work(connection); } finally { connection.close(); }
}

describe("revisão manual do plano", () => {
  it("salva, aprova a versão exata, sobrevive ao reinício e não executa nada", () => {
    const goal = planning();
    const saved = save(goal, [step("a", { suggested: { provider: "sample-agent", model: null } })]);
    expect(saved).toMatchObject({ goal: { status: "waiting_approval", approval: null }, approval: null, obsolete: false,
      record: { plan: { version: 1, origin: "operator" }, goalRevision: goal.revision + 1, review: { planner: null, balance: { unallocatedTokens: 9_000, unallocatedAttempts: 8 } } } });
    const approved = plans.decide(goal.id, decision(saved, { reason: "Conferido" }));
    expect(approved).toMatchObject({ goal: { status: "ready" }, approval: { planVersion: 1, definitionVersion: 1, decision: "approved", reason: "Conferido" } });
    store.close();
    store = new SqliteControlRoomStore(path);
    connect();
    expect(plans.view(goal.id)).toEqual(approved);
    expect(service.listTasks()).toEqual([]);
    expect(store.goals.listGoalReservations(goal.id)).toEqual([]);
    expect(store.consumption.list()).toEqual([]);
    expect(run).not.toHaveBeenCalled();
  });

  it("recusa revisão, versão do plano ou definição antigas sem gravar", () => {
    const goal = planning();
    const first = save(goal, [step("a")]);
    expect(() => save(goal, [step("b")])).toThrow(status(409));
    for (const change of [{ expectedRevision: goal.revision }, { planVersion: 2 }, { definitionVersion: 2 }]) {
      expect(() => plans.decide(goal.id, decision(first, change)), JSON.stringify(change)).toThrow(status(409));
    }
    const again = plans.move(goal.id, "planning", { expectedRevision: first.goal.revision, reason: "Ajustar" });
    expect(() => save(again, [step("b")], null)).toThrow("plano mudou");
    expect(plans.history(goal.id)).toMatchObject({ versions: [{ version: 1 }], decisions: [] });
  });

  it("exige motivo para rejeitar e reabrir, e guarda o histórico", () => {
    const first = save(planning(), [step("a")]);
    const { id } = first.goal;
    expect(() => plans.decide(id, decision(first, { decision: "rejected" }))).toThrow(status(400));
    expect(() => plans.move(id, "planning", { expectedRevision: first.goal.revision })).toThrow(status(400));
    const rejected = plans.decide(id, decision(first, { decision: "rejected", reason: "Falta revisar" }));
    expect(rejected).toMatchObject({ goal: { status: "planning", statusReason: "Falta revisar" }, approval: null });
    save(rejected.goal, [step("a", { title: "Mudou" }), step("b", { dependsOn: ["a"] })], 1, { reason: "Nova etapa" });
    expect(plans.history(id)).toMatchObject({
      versions: [{ version: 1, stepCount: 1, reason: null }, { version: 2, stepCount: 2, reason: "Nova etapa" }], decisions: [{ planVersion: 1, decision: "rejected", reason: "Falta revisar" }]
    });
    expect(plans.get(id, 1).plan.steps[0]!.title).toBe("Etapa a");
    expect(() => plans.get(id, 3)).toThrow(status(404));
  });

  it("uma edição posterior invalida a aprovação e nunca aprova a versão seguinte", () => {
    const first = save(planning(), [step("a"), step("b", { dependsOn: ["a"] })]);
    const { id } = first.goal;
    const approved = plans.decide(id, decision(first));
    const reopened = plans.move(id, "planning", { expectedRevision: approved.goal.revision, reason: "Retirar uma etapa" });
    expect(plans.view(id).approval).toBeNull();
    const second = save(reopened, [step("a")], 1);
    expect(second).toMatchObject({ approval: null, goal: { status: "waiting_approval", approval: null } });
    // The generic write cannot be used to approve without naming the version.
    const implicit = transitionGoal(second.goal, { to: "ready", actor: "operator", expectedRevision: second.goal.revision, reason: null }, now);
    expect(() => store.goals.replaceGoal(implicit, second.goal.revision)).toThrow("indicar a versão");
    const draft = plans.move(id, "draft", { expectedRevision: second.goal.revision, reason: "Mudar a meta" });
    const edited = goals.update(id, definition({ title: "Outra" }), draft.revision);
    expect(plans.view(id)).toMatchObject({ obsolete: true, approval: null, analysis: null });
    const replanned = plans.move(id, "planning", { expectedRevision: edited.revision });
    const third = save(replanned, [step("a")], 2);
    expect(third).toMatchObject({ obsolete: false, record: { plan: { version: 3, goalDefinitionVersion: 2 } } });
  });

  it("desfaz plano, evento e estado quando a gravação falha", () => {
    const goal = planning();
    raw((connection) => connection.exec("CREATE TRIGGER falha BEFORE INSERT ON goal_plans BEGIN SELECT RAISE(ABORT, 'falha injetada'); END"));
    expect(() => save(goal, [step("a")])).toThrow("falha injetada");
    expect(goals.get(goal.id)).toEqual(goal);
    expect(goals.events(goal.id)).toHaveLength(2);
    expect(store.goals.getGoalPlan(goal.id)).toBeNull();
  });
});

describe("limites e escopo do plano", () => {
  it("recusa dependências, provedor e tetos inválidos", () => {
    const goal = planning();
    const refusals: GoalStepDefinition[][] = [
      [step("a", { dependsOn: ["x"] })], [step("a", { dependsOn: ["b"] }), step("b", { dependsOn: ["a"] })], [step("a", { suggested: { provider: "outro", model: null } })],
      [step("a", { limits: { maxTokens: 10_001, maxDurationMinutes: 1, maxAttempts: 1 } })], [step("a", { goalCriterionIds: ["nenhum"] })]
    ];
    for (const steps of refusals) expect(() => save(goal, steps)).toThrow(status(400));
    expect(goals.get(goal.id)).toEqual(goal);
  });

  it("encontra pastas sobrepostas e aplica a política da Área alcançada", () => {
    const goal = planning();
    expect(() => save(goal, [step("a", writes(".", areaId)), step("b", writes("src/interno"))])).toThrow("mesmo local");
    expect(() => save(goal, [step("a", writes(".")), step("b", writes(".", null, project.directories[0]!.id))])).toThrow("mesmo local");
    store.saveAreaAutonomy(areaId, { profile: "advanced", rules: { edit: "deny" }, paths: [] });
    expect(() => save(goal, [step("a", writes("src/interno"))])).toThrow("dentro de uma Área");
    const { record } = save(goal, [step("a", writes("."))]);
    expect(record!.review.analysis.issues).toEqual(expect.arrayContaining([expect.objectContaining({ code: "policy_partial" })]));
  });

  it("recusa um destino que passa por um atalho", async () => {
    await symlink(join(home, "extra"), join(home, "um", "atalho"), process.platform === "win32" ? "junction" : "dir");
    expect(() => save(planning(), [step("a", writes("atalho/novo"))])).toThrow("atalho");
  });

  it("confere de novo ao aprovar: política e pasta principal", () => {
    const view = save(planning(), [step("a", writes("src"))]);
    const { id } = view.goal;
    store.saveAutonomy(project.id, { profile: "advanced", rules: { edit: "deny" }, paths: [] });
    expect(() => plans.decide(id, decision(view))).toThrow(status(409));
    store.saveAutonomy(project.id, null);
    const directories = [...project.directories].reverse();
    store.updateProject({ ...project, path: directories[0]!.path, directories });
    expect(() => plans.decide(id, decision(view))).toThrow("pasta principal");
    expect(goals.get(id)).toEqual(view.goal);
    expect(plans.decide(id, decision(view, { decision: "rejected", reason: "Refazer" })).goal.status).toBe("planning");
  });

  it("uma revisão demorada recusa tetos que não cabem mais no prazo, e uma versão menor é aprovada", () => {
    const long = (maxDurationMinutes: number) => step("a", { limits: { maxTokens: 1_000, maxDurationMinutes, maxAttempts: 1 } });
    const view = save(planning(), [long(1_380)]);
    const { id } = view.goal;
    now = new Date(start.getTime() + 2 * 3_600_000);
    expect(plans.view(id).analysis!.issues).toEqual([expect.objectContaining({ code: "time_limit", severity: "error" })]);
    expect(() => plans.decide(id, decision(view))).toThrow("prazo");
    expect(goals.get(id)).toEqual(view.goal);
    expect(plans.history(id).decisions).toEqual([]);
    const rejected = plans.decide(id, decision(view, { decision: "rejected", reason: "Tetos longos" }));
    expect(rejected.goal.status).toBe("planning");
    const smaller = save(rejected.goal, [long(1_320)], 1);
    expect(plans.decide(id, decision(smaller))).toMatchObject({ goal: { status: "ready" }, approval: { planVersion: 2 } });
  });

  it("soma os tetos das etapas que não podem rodar ao mesmo tempo", () => {
    const limits = { maxTokens: 1_000, maxDurationMinutes: 800, maxAttempts: 1 };
    const goal = planning();
    expect(() => save(goal, [step("escreve", { ...writes("src"), limits }), step("le", { limits })])).toThrow("não podem rodar ao mesmo tempo");
    expect(save(goal, [step("um", { limits }), step("dois", { limits })]).goal.status).toBe("waiting_approval");
  });

  it("um envio sem resultado impede salvar, e o teto dele continua comprometido depois do reinício", () => {
    const goal = planning();
    store.goals.reserveGoalTurn({ id: "goal-plan-x", goalId: goal.id, expectedRevision: goal.revision, estimatedTokens: 5_000, purpose: "planning" }, now);
    expect(() => save(goal, [step("a")])).toThrow("sem resultado");
    expect(planner.recoverInterrupted()).toBe(1);
    const recovered = goals.get(goal.id);
    const sized = (maxTokens: number) => [step("a", { limits: { maxTokens, maxDurationMinutes: 60, maxAttempts: 1 } })];
    expect(() => save(recovered, sized(5_001))).toThrow("tokens");
    expect(plans.decide(goal.id, decision(save(recovered, sized(5_000)))).goal.status).toBe("ready");
  });

  it("só uma de duas decisões concorrentes é gravada", () => {
    const view = save(planning(), [step("a")]);
    const { id } = view.goal;
    const other = new SqliteControlRoomStore(path);
    try {
      const otherService = new ControlRoomService(other);
      const providers = () => ["sample-agent"];
      const otherGoals = new LocalGoalService({ store: other.goals, service: otherService, providers, now: () => now });
      new LocalGoalPlanService({ goals: otherGoals, store: other.goals, service: otherService, providers, now: () => now })
        .decide(id, decision(view, { decision: "rejected", reason: "Outra janela" }));
    } finally { other.close(); }
    expect(() => plans.decide(id, decision(view))).toThrow(status(409));
    expect(plans.history(id).decisions).toMatchObject([{ decision: "rejected" }]);
    expect(goals.get(id).status).toBe("planning");
  });

  it("depois do prazo não aprova, e a rejeição permite corrigir a definição", () => {
    const view = save(planning(), [step("a")]);
    now = new Date("2026-01-12T12:00:00.000Z");
    expect(() => plans.decide(view.goal.id, decision(view))).toThrow(status(409));
    expect(plans.decide(view.goal.id, decision(view, { decision: "rejected", reason: "Prazo" })).goal.status).toBe("draft");
  });
});

describe("planejamento automático integrado", () => {
  it("salva o resultado para revisão, preserva a análise e não repete o envio", async () => {
    const goal = planning();
    const request = generation(goal);
    const [view, joined] = await Promise.all([plans.generate(goal.id, request), plans.generate(goal.id, request)]);
    expect(joined).toEqual(view);
    expect(view).toMatchObject({ goal: { status: "waiting_approval", usage: { tokens: 300, attempts: 1 } }, approval: null, planning: false, record: { plan: { version: 1, origin: "planner" },
      review: { requestId: request.requestId, recommendations: [{ stepId: "a", provider: "sample-agent" }], planner: { tokens: 300 }, balance: { available: { tokens: 9_700 } } } } });
    expect(await plans.generate(goal.id, request)).toEqual(view);
    expect(run).toHaveBeenCalledOnce();
    // A fifth of the 24 hours stays out of the ceilings, so a review of up to 288 minutes still fits.
    expect(view.record!.plan.steps[0]!.limits.maxDurationMinutes).toBe(1_152);
    now = new Date(start.getTime() + 289 * 60_000);
    expect(() => plans.decide(goal.id, decision(view))).toThrow("prazo");
    now = new Date(start.getTime() + 288 * 60_000);
    expect(plans.decide(goal.id, decision(view)).goal.status).toBe("ready");
    expect(service.listTasks()).toEqual([]);
    expect(run).toHaveBeenCalledOnce();
  });

  it("não envia quando o prazo não deixa margem para a revisão", async () => {
    const goal = planning();
    now = new Date(Date.parse(goal.definition.limits.deadline) - 10 * 60_000);
    await expect(plans.generate(goal.id, generation(goal))).rejects.toThrow("revisão");
    expect(run).not.toHaveBeenCalled();
    expect(store.goals.listGoalReservations(goal.id)).toEqual([]);
  });

  it("replaneja depois da aprovação, descarta a decisão antiga e soma o consumo", async () => {
    const goal = planning();
    const first = await plans.generate(goal.id, generation(goal));
    const approved = plans.decide(goal.id, decision(first));
    const again = plans.move(goal.id, "planning", { expectedRevision: approved.goal.revision, reason: "Replanejar" });
    const second = await plans.generate(goal.id, generation(again));
    expect(second).toMatchObject({ approval: null, goal: { status: "waiting_approval", usage: { tokens: 600, attempts: 2 } }, record: { plan: { version: 2 } } });
    expect(() => plans.decide(goal.id, decision(first))).toThrow(status(409));
    expect(plans.decide(goal.id, decision(second)).approval).toMatchObject({ planVersion: 2 });
    expect(service.listTasks()).toEqual([]);
  });

  it("não envia sem confirmação e teto, nem substitui o plano manual em silêncio", async () => {
    const goal = planning();
    await expect(plans.generate(goal.id, generation(goal, { confirmExternal: undefined }))).rejects.toEqual(status(400));
    await expect(plans.generate(goal.id, generation(goal, { ceiling: undefined }))).rejects.toEqual(status(400));
    const manual = save(goal, [step("a")]);
    const again = plans.move(goal.id, "planning", { expectedRevision: manual.goal.revision, reason: "Usar IA" });
    await expect(plans.generate(goal.id, generation(again))).rejects.toThrow("editado por você");
    expect(run).not.toHaveBeenCalled();
    expect((await plans.generate(goal.id, generation(again, { replaceManualPlan: true }))).record!.plan).toMatchObject({ version: 2, origin: "planner" });
  });

  it.each(["draft", "cancel"] as const)("interrompe o planejamento quando a meta muda: %s", async (action) => {
    const goal = planning();
    run.mockImplementationOnce((sent) => new Promise((resolve) => {
      sent.signal!.addEventListener("abort", () => resolve({ ...answer(), status: "error" }), { once: true });
      expect(() => save(goal, [step("a")])).toThrow("sendo planejada");
      if (action === "draft") plans.move(goal.id, "draft", { expectedRevision: goal.revision });
      else goals.cancel(goal.id, goal.revision);
    }));
    await expect(plans.generate(goal.id, generation(goal))).rejects.toThrow("cancelado");
    expect(store.goals.getGoalPlan(goal.id)).toBeNull();
    expect(goals.get(goal.id)).toMatchObject({ status: action === "draft" ? "draft" : "cancelled", usage: { attempts: 1 } });
  });
});

describe("API dos planos", () => {
  async function listen(configured = true): Promise<string> {
    const server = createControlRoomApi({ service, goals, ...(configured ? { goalPlans: plans } : {}) });
    servers.push(server);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    return `http://127.0.0.1:${(server.address() as { port: number }).port}/api/control-room/goals`;
  }
  async function call<T = { error: string }>(url: string, body?: unknown): Promise<{ status: number; body: T }> {
    const response = await fetch(url, body === undefined ? {} : { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
    return { status: response.status, body: await response.json() as T };
  }

  it("percorre planejamento, plano manual, decisão e histórico", async () => {
    const base = await listen();
    const draft = goals.create(definition());
    const url = `${base}/${draft.id}`;
    const { body: goal } = await call<Goal>(`${url}/planning`, { expectedRevision: 1 });
    const saved = await call<GoalPlanView>(`${url}/plans`, { expectedRevision: goal.revision, previousVersion: null, plan: { summary: "Resumo", steps: [step("a")] } });
    expect(saved).toMatchObject({ status: 201, body: { goal: { status: "waiting_approval" } } });
    expect((await call(`${url}/plans/decision`, decision(saved.body, { planVersion: 9 }))).status).toBe(409);
    expect(await call<GoalPlanView>(`${url}/plans/decision`, decision(saved.body))).toMatchObject({ status: 200, body: { goal: { status: "ready" }, approval: { planVersion: 1 } } });
    expect((await call<GoalPlanHistory>(`${url}/plans/history`)).body).toMatchObject({ versions: [{ version: 1 }], decisions: [{ decision: "approved" }] });
    expect((await call(`${url}/plans/1`)).status).toBe(200);
    expect(await call(`${url}/plans/cancel`, {})).toMatchObject({ status: 200, body: { cancelled: false } });
    expect(service.listTasks()).toEqual([]);
  });

  it("recusa campos extras, endereços desconhecidos e pedidos sem confirmação", async () => {
    const base = await listen();
    const goal = planning();
    const url = `${base}/${goal.id}`;
    const body = { expectedRevision: goal.revision, previousVersion: null, plan: { summary: "Resumo", steps: [step("a")] } };
    expect((await call(`${url}/plans`, { ...body, approved: true })).status).toBe(400);
    expect((await call(`${url}/plans/generate`, { expectedRevision: goal.revision })).status).toBe(400);
    for (const suffix of ["plans/run", "plans/1/run", "plans/history", "run", "start"]) expect((await call(`${url}/${suffix}`, body)).status, suffix).toBe(404);
    expect((await call(`${base}/ausente/plans`)).status).toBe(404);
    expect((await call(`${await listen(false)}/${goal.id}/plans`)).status).toBe(400);
    expect(run).not.toHaveBeenCalled();
    expect(goals.get(goal.id)).toEqual(goal);
  });
});

describe("migração 8", () => {
  const downgrade = (extra = "") => raw((connection) => {
    connection.pragma("foreign_keys = OFF");
    connection.exec(`DROP TABLE goal_plan_decisions; DROP TABLE goal_plans; ${extra}`);
    connection.pragma("user_version = 7");
  });
  const version = () => raw((connection) => connection.pragma("user_version", { simple: true }));

  it("acrescenta os planos a um banco da versão 7 e preserva as metas", () => {
    const goal = planning();
    const before = goals.history(goal.id);
    store.close();
    downgrade();
    store = new SqliteControlRoomStore(path);
    connect();
    expect(version()).toBe(currentSchemaVersion);
    expect(goals.get(goal.id)).toEqual(goal);
    expect(goals.history(goal.id)).toEqual(before);
    expect(save(goal, [step("a")]).record!.plan.version).toBe(1);
    expect(raw((connection) => connection.pragma("foreign_key_check"))).toEqual([]);
  });

  it("uma falha no passo mantém a versão 7 intacta", () => {
    store.close();
    downgrade("CREATE TABLE goal_plans_by_request (id TEXT)");
    expect(() => new SqliteControlRoomStore(path)).toThrow("goal_plans_by_request");
    expect(version()).toBe(7);
    raw((connection) => connection.exec("DROP TABLE goal_plans_by_request"));
    store = new SqliteControlRoomStore(path);
  });

  it("versões e decisões só recebem acréscimos", () => {
    const view = save(planning(), [step("a")]);
    plans.decide(view.goal.id, decision(view));
    for (const table of ["goal_plans", "goal_plan_decisions"]) {
      for (const sql of [`DELETE FROM ${table}`, `UPDATE ${table} SET reason = 'x'`]) expect(() => raw((connection) => connection.exec(sql)), sql).toThrow("append-only");
    }
  });
});
