import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { GoalPlanner } from "../src/control-room/goal-planner.js";
import { LocalGoalService } from "../src/control-room/goals.js";
import { ProjectAreas } from "../src/control-room/project-areas.js";
import { ControlRoomTaskExecutor } from "../src/control-room/task-executor.js";
import type { ConsumptionView } from "../src/core/consumption-budget.js";
import { taskKinds, type AgentAdapter, type AgentRunRequest, type AgentRunResult } from "../src/core/contracts.js";
import { ControlRoomService } from "../src/core/control-room-service.js";
import type { LocalProject } from "../src/core/control-room.js";
import type { GoalPlan, GoalPlanContext, GoalStep } from "../src/core/goal-plan-types.js";
import { allocateGoalResources, checkGoalBudgets, parseGoalDraft, scheduleGoalSteps, type GoalStepForecast } from "../src/core/goal-planning.js";
import { transitionGoal } from "../src/core/goal-state.js";
import type { Goal } from "../src/core/goal-types.js";
import { Orchestrator } from "../src/core/orchestrator.js";
import { ProviderRegistry } from "../src/core/provider-registry.js";
import type { RoutingEstimateFigure, RoutingPreview } from "../src/core/routing-intelligence-types.js";
import { SqliteControlRoomStore } from "../src/persistence/sqlite-control-room-store.js";
import { descriptorOf } from "./helpers.js";

const start = new Date("2026-01-10T12:00:00.000Z");
const status = (statusCode: number) => expect.objectContaining({ statusCode });
const unknown: RoutingEstimateFigure = { samples: 0, needed: 3, range: null };
const figure = (typical: number, high: number): RoutingEstimateFigure => ({ samples: 5, needed: 3, range: { low: 1, typical, high, confidence: "low" } });

describe("regras do planejamento", () => {
  const step = (id: string, change: Partial<GoalStep> = {}): GoalStep => ({
    id, title: id, description: "d", instructions: id, projectId: "p", areaIds: ["core"], dependsOn: [], goalCriterionIds: ["ok"], criteria: [], suggested: null,
    estimates: { tokens: null, durationMinutes: null }, limits: { maxTokens: 1, maxDurationMinutes: 10, maxAttempts: 1 },
    permissions: { create: false, edit: false, targets: [] }, priority: "normal", status: "pending", ...change
  });
  const area = (id: string, path: string) => ({ id, projectId: "p", directoryId: "d1", name: id, path, state: "active" as const });
  const context: GoalPlanContext = { now: start, autonomy: [], references: { project: { id: "p", directoryIds: ["d1"] }, areas: [area("core", "src/core"), area("ui", "src/ui")], providers: [] } };
  const writes = (areaId: string) => ({ create: false, edit: true, targets: [{ areaId, directoryId: null, path: "a" }] });
  const forecast = (tokens: RoutingEstimateFigure, duration = unknown): GoalStepForecast => ({ tokens, duration });

  it("separa quem lê de quem escreve no mesmo local", () => {
    const steps = [step("writer", { permissions: writes("core") }), step("reader"), step("other", { areaIds: ["ui"], permissions: writes("ui") })];
    const schedule = scheduleGoalSteps(steps, context);
    expect(schedule).toMatchObject({ safeParallelGroups: [["writer", "other"], ["reader"]], safeMinutes: 20, readWriteRisks: [{ writer: "writer", reader: "reader" }] });
    expect(scheduleGoalSteps([steps[0]!, step("reader", { dependsOn: ["writer"] })], context).readWriteRisks).toEqual([]);
  });

  it("uma etapa sem Área lê o projeto inteiro", () => {
    expect(scheduleGoalSteps([step("whole", { areaIds: [] }), step("writer", { permissions: writes("ui"), areaIds: ["ui"] })], context).safeParallelGroups).toHaveLength(2);
  });

  it("divide o saldo sem inventar estimativas", () => {
    const [known, blank] = allocateGoalResources([step("a"), step("b", { areaIds: ["ui"] })], new Map([["a", forecast(figure(100, 200), figure(60_000, 120_000))]]),
      { tokens: 1_000, attempts: 4, minutes: 60 }, context);
    expect(known).toMatchObject({ estimates: { tokens: 100, durationMinutes: 1 }, limits: { maxAttempts: 2, maxTokens: 400, maxDurationMinutes: 4 } });
    expect(blank!.estimates).toEqual({ tokens: null, durationMinutes: null });
    expect(known!.limits.maxTokens + blank!.limits.maxTokens).toBeLessThanOrEqual(1_000);
  });

  it("os tetos em sequência nunca passam do prazo", () => {
    const steps = [step("a"), step("b", { dependsOn: ["a"] }), step("c", { dependsOn: ["b"] })];
    const allocated = allocateGoalResources(steps, new Map([["b", forecast(unknown, figure(60_000, 600_000))]]), { tokens: 100, attempts: 3, minutes: 31 }, context);
    expect(scheduleGoalSteps(allocated, context).safeMinutes).toBeLessThanOrEqual(31);
  });

  it("recusa o que não cabe em tokens, tentativas ou prazo", () => {
    const forecasts = new Map([["a", forecast(figure(100, 200), figure(60_000, 600_000))]]);
    const allocate = (available: Partial<{ tokens: number; attempts: number; minutes: number }>) =>
      () => allocateGoalResources([step("a")], forecasts, { tokens: 200, attempts: 1, minutes: 10, ...available }, context);
    expect(allocate({})).not.toThrow();
    expect(allocate({ tokens: 199 })).toThrow("tokens");
    expect(allocate({ attempts: 0 })).toThrow("tentativas");
    expect(allocate({ minutes: 9 })).toThrow("minutos");
    expect(() => allocateGoalResources([step("a", { dependsOn: ["a"] })], forecasts, { tokens: 200, attempts: 1, minutes: 10 }, context)).toThrow("ciclo");
  });

  it("compara o histórico com os orçamentos locais", () => {
    const view = (used: number, renewsAt: string): ConsumptionView => ({ stage: "budget", changedAt: null, budget: { alerts: [70, 85], blockPercent: 90, rules: [] },
      budgets: [{ scope: "project", target: "p", period: "daily", limit: 1_000, source: "rule", used, withoutTotal: 0, percent: 0, state: "ok", since: start.toISOString(), renewsAt }] });
    const check = (used: number, tokens: number | null, renewsAt = "2026-01-11T00:00:00.000Z") =>
      checkGoalBudgets(view(used, renewsAt), [{ stepId: "a", provider: "x", tokens }], "p", "2026-01-12T00:00:00.000Z");
    expect(check(0, 500)).toEqual([]);
    expect(check(0, null)).toEqual([expect.stringContaining("Falta histórico")]);
    expect(check(600, 500)).toEqual([expect.stringContaining("renovação")]);
    expect(() => check(600, 500, "2026-01-13T00:00:00.000Z")).toThrow(status(409));
    expect(() => check(0, 901)).toThrow("não cabem");
    expect(checkGoalBudgets({ ...view(999, ""), stage: "history" }, [{ stepId: "a", provider: "x", tokens: 5 }], "p", "")).toEqual([]);
  });

  it("não aceita limites, agente ou estado escritos pelo modelo", () => {
    for (const field of ["limits", "suggested", "estimates", "projectId", "status"]) {
      expect(() => parseGoalDraft({ summary: "s", steps: [{ id: "a", kind: "testing", [field]: {} }] }, "p")).toThrow(status(400));
    }
    expect(() => parseGoalDraft(null, "p")).toThrow("JSON");
  });
});

describe("planejador de metas", () => {
  let home: string;
  let store: SqliteControlRoomStore;
  let service: ControlRoomService;
  let goals: LocalGoalService;
  let project: LocalProject;
  let areaId: string;
  let current: GoalPlan | null;
  let run: ReturnType<typeof vi.fn<(request: AgentRunRequest) => Promise<AgentRunResult>>>;
  let authenticated: boolean;
  let adapter: AgentAdapter;

  beforeEach(async () => {
    home = await mkdtemp(join(tmpdir(), "eleazar-planejador-"));
    await mkdir(join(home, "um", "src"), { recursive: true });
    store = new SqliteControlRoomStore(join(home, "dados", "control-room.sqlite"));
    service = new ControlRoomService(store);
    project = service.registerProject({ name: "Um", directories: [{ path: join(home, "um") }] });
    areaId = new ProjectAreas(service).create(project.id, project.directories[0]!.id, "src", "Código").id;
    goals = new LocalGoalService({ store: store.goals, service, providers: () => ["sample-agent"], now: () => start });
    current = null;
    authenticated = true;
    run = vi.fn<(request: AgentRunRequest) => Promise<AgentRunResult>>(async () => answer());
    adapter = {
      provider: "sample-agent", supportedTasks: new Set(taskKinds), run: (request) => run(request),
      health: async () => ({ provider: "sample-agent", available: true, authenticated: true, detail: "teste" }),
      verify: async () => ({ provider: "sample-agent", connected: true, authenticated, detail: "teste", models: [{ id: "small", name: "Small" }], defaultModel: "small", checkedAt: start.toISOString() })
    };
  });
  afterEach(async () => { store.close(); await rm(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); });

  const drafted = (id: string, change: object = {}) => ({ id, title: `Etapa ${id}`, description: "Descrição", instructions: `Fazer ${id}`, kind: "implementation", areaIds: [areaId],
    dependsOn: [], goalCriterionIds: ["ok"], criteria: [], permissions: { create: false, edit: false, targets: [] }, priority: "normal", ...change });
  const answer = (change: Partial<AgentRunResult> = {}, steps: unknown[] = [drafted("a")]): AgentRunResult =>
    ({ provider: "sample-agent", status: "success", response: JSON.stringify({ summary: "Resumo", steps }), durationMs: 5, usage: { total: 300 }, ...change });
  const preview = (tokens = unknown): RoutingPreview => ({ selected: { provider: "sample-agent", model: "small" }, reason: "Motivo do motor.",
    estimate: { suspended: null, alternative: null, quotas: [], recommended: { provider: "sample-agent", model: "small", reasons: ["Motivo do motor."], tokens, duration: unknown } } }) as unknown as RoutingPreview;
  const routing = { previewRouting: vi.fn(async () => preview()) };
  function planner(): GoalPlanner {
    routing.previewRouting.mockReset().mockImplementation(async () => preview());
    return new GoalPlanner({ goals, store: store.goals, service, routing, consumption: store.consumption, quota: () => null, currentPlan: () => current, now: () => start,
      registry: new ProviderRegistry([{ descriptor: descriptorOf("sample-agent", { supportsToolDenial: true, areaExecution: true }), adapter }]) });
  }
  function planning(change: object = {}): Goal {
    const draft = goals.create({ title: "Meta", objective: "Objetivo", projectId: project.id, areaIds: [areaId], priority: "normal",
      criteria: [{ id: "ok", description: "Revisão", kind: "operator_review" }], limits: { deadline: "2026-01-11T12:00:00.000Z", maxTokens: 10_000, maxAttempts: 10, maxStepsWithoutProgress: 2 },
      allowedProviders: ["sample-agent"], routingStrategy: "economy", autonomyProfile: "automatic", ...change });
    const moved = transitionGoal(draft, { to: "planning", actor: "operator", expectedRevision: draft.revision, reason: null }, start);
    expect(store.goals.replaceGoal(moved, draft.revision)).toBe(true);
    return moved.goal;
  }
  const request = (goal: Goal, change: object = {}) => ({ requestId: randomUUID(), expectedRevision: goal.revision, confirmExternal: true, ceiling: { maxTokens: 1_000, maxDurationMinutes: 5 }, ...change });
  const recorded = () => store.consumption.list().filter(({ origin }) => origin === "goal_planning");

  it("planeja sem ferramentas, cobra o planejamento e não inicia nada", async () => {
    const goal = planning();
    const result = await planner().plan(goal.id, request(goal));
    expect(run).toHaveBeenCalledOnce();
    const sent = run.mock.calls[0]![0];
    expect(sent).toMatchObject({ tools: "deny", model: "small", timeoutMs: 300_000 });
    expect(sent.cwd.startsWith(home)).toBe(false);
    expect(sent.prompt).not.toContain(home);
    expect(routing.previewRouting).toHaveBeenCalledWith(expect.objectContaining({ areaId, kind: "implementation" }), { strategy: "economy", providers: ["sample-agent"] });
    expect(result.plan).toMatchObject({ version: 1, origin: "planner", steps: [{ id: "a", status: "pending", suggested: { provider: "sample-agent", model: "small" },
      estimates: { tokens: null, durationMinutes: null }, limits: { maxTokens: 9_700, maxAttempts: 3 } }] });
    expect(result.recommendations[0]!.reasons.join(" ")).toContain("não uma estimativa");
    expect(goals.get(goal.id)).toMatchObject({ status: "planning", revision: result.goalRevision, usage: { tokens: 300, attempts: 1, stepsWithoutProgress: 0 } });
    expect(recorded()).toMatchObject([{ state: "completed", projectId: project.id, tokens: { total: 300 } }]);
    expect(service.listTasks()).toEqual([]);
  });

  it("usa o histórico na estimativa e recusa quando ele não cabe no saldo", async () => {
    const goal = planning();
    const service = planner();
    routing.previewRouting.mockImplementation(async () => preview(figure(400, 800)));
    const { plan, goalRevision } = await service.plan(goal.id, request(goal));
    expect(plan.steps[0]).toMatchObject({ estimates: { tokens: 400 }, limits: { maxTokens: 2_400 } });
    routing.previewRouting.mockImplementation(async () => preview(figure(400, 9_900)));
    await expect(service.plan(goal.id, request(goal, { expectedRevision: goalRevision }))).rejects.toThrow("Pelo histórico");
    expect(goals.get(goal.id).usage.tokens).toBe(600);
  });

  it("exige pedido explícito, revisão atual, login e espaço para as etapas antes de enviar", async () => {
    const goal = planning();
    const service = planner();
    await expect(service.plan(goal.id, request(goal, { confirmExternal: false }))).rejects.toEqual(status(400));
    await expect(service.plan(goal.id, request(goal, { expectedRevision: 1 }))).rejects.toEqual(status(409));
    await expect(service.plan(goal.id, request(goal, { ceiling: { maxTokens: 10_000, maxDurationMinutes: 5 } }))).rejects.toThrow("não deixaria");
    await expect(service.plan(goal.id, request(goal, { agent: { provider: "sample-agent", model: "outro" } }))).rejects.toThrow("não anuncia");
    await expect(service.plan(goal.id, request(goal, { memories: [{ id: "nenhuma", version: 1 }] }))).rejects.toEqual(status(409));
    authenticated = false;
    await expect(service.plan(goal.id, request(goal))).rejects.toThrow("login");
    expect(run).not.toHaveBeenCalled();
    expect(store.goals.listGoalReservations(goal.id)).toEqual([]);
  });

  it("não envia uma meta com segredo entre aspas", async () => {
    const goal = planning({ objective: `Use password: "${"a".repeat(12)}"` });
    await expect(planner().plan(goal.id, request(goal))).rejects.toThrow("segredo");
    expect(run).not.toHaveBeenCalled();
  });

  it("envia só a memória aprovada que foi selecionada", async () => {
    const at = start.toISOString();
    const memory = (id: string, state: "approved" | "pending") => ({ id, projectId: project.id, areaId, kind: "decision" as const, text: `Texto ${id}`, status: state, version: 1, createdAt: at, updatedAt: at,
      sources: [{ conversationId: "c", coordinationId: "k", runId: "r", revision: 1, subtaskId: "s", title: "t", files: [] }] });
    store.createProjectMemories([memory("m1", "approved"), memory("m2", "approved"), memory("m3", "pending")]);
    const goal = planning();
    const service = planner();
    await expect(service.plan(goal.id, request(goal, { memories: [{ id: "m3", version: 1 }] }))).rejects.toEqual(status(409));
    await service.plan(goal.id, request(goal, { memories: [{ id: "m1", version: 1 }] }));
    expect(run.mock.calls[0]![0].prompt).toContain("Texto m1");
    expect(run.mock.calls[0]![0].prompt).not.toContain("Texto m2");
  });

  it("registra o consumo de falhas e respostas inválidas, sem repassar o erro do provedor", async () => {
    const goal = planning();
    const service = planner();
    run.mockResolvedValueOnce(answer({ status: "error", error: "C:/segredo", usage: { total: 40 } }));
    await expect(service.plan(goal.id, request(goal))).rejects.toThrow(/^(?!.*segredo).*consumo foi registrado/);
    run.mockResolvedValueOnce(answer({ response: "não sei" }));
    await expect(service.plan(goal.id, request(goal, { expectedRevision: goal.revision + 1 }))).rejects.toThrow("JSON");
    run.mockRejectedValueOnce(new Error("caiu"));
    await expect(service.plan(goal.id, request(goal, { expectedRevision: goal.revision + 2 }))).rejects.toEqual(status(502));
    expect(goals.get(goal.id).usage).toMatchObject({ tokens: 340, tokensComplete: false, attempts: 3 });
    expect(recorded().map(({ state }) => state).sort()).toEqual(["completed", "failed", "failed"]);
  });

  it("libera a reserva quando nada foi enviado", async () => {
    const goal = planning();
    run.mockResolvedValueOnce({ provider: "sample-agent", status: "error", response: "", durationMs: 1, notStarted: true });
    await expect(planner().plan(goal.id, request(goal))).rejects.toThrow("Nada foi enviado");
    expect(goals.get(goal.id)).toEqual(goal);
    expect(store.goals.listGoalReservations(goal.id)).toMatchObject([{ state: "released" }]);
  });

  it("une o mesmo pedido, recusa outro e nunca reenvia o mesmo identificador", async () => {
    const goal = planning();
    const service = planner();
    const same = request(goal);
    const [first, second] = [service.plan(goal.id, same), service.plan(goal.id, same)];
    await expect(service.plan(goal.id, request(goal))).rejects.toThrow("já está sendo planejada");
    const [left, right] = await Promise.all([first, second]);
    expect(left).toBe(right);
    await expect(service.plan(goal.id, { ...same, expectedRevision: left.goalRevision })).rejects.toThrow("já foi reservado");
    expect(run).toHaveBeenCalledOnce();
    expect(service.hasActive()).toBe(false);
  });

  it("cancela o turno e mantém o que pode ter sido consumido", async () => {
    const goal = planning();
    const service = planner();
    run.mockImplementationOnce((sent) => new Promise((resolve) => {
      sent.signal!.addEventListener("abort", () => resolve(answer({ status: "error", usage: {} })), { once: true });
      service.cancel(goal.id);
    }));
    await expect(service.plan(goal.id, request(goal))).rejects.toThrow("cancelado");
    expect(service.cancel(goal.id)).toBe(false);
    expect(recorded()).toMatchObject([{ state: "cancelled" }]);
    expect(goals.get(goal.id).usage).toMatchObject({ tokensComplete: false, attempts: 1 });
  });

  it("descarta o plano quando a meta muda durante o envio", async () => {
    const goal = planning();
    run.mockImplementationOnce(async () => { goals.cancel(goal.id, goal.revision); return answer(); });
    await expect(planner().plan(goal.id, request(goal))).rejects.toThrow("mudou durante");
    expect(goals.get(goal.id)).toMatchObject({ status: "cancelled", usage: { tokens: 300 } });
  });

  it("respeita o plano manual, o agente fixado e as etapas concluídas", async () => {
    const goal = planning();
    const service = planner();
    const first = await service.plan(goal.id, request(goal));
    current = { ...first.plan, origin: "operator", steps: first.plan.steps.map((step) => ({ ...step, status: "completed" })) };
    const next = request(goal, { expectedRevision: first.goalRevision });
    await expect(service.plan(goal.id, next)).rejects.toThrow("editado por você");
    run.mockResolvedValueOnce(answer({}, [drafted("b", { dependsOn: ["a"] })]));
    routing.previewRouting.mockClear();
    const agent = { provider: "sample-agent", model: "small" };
    const result = await service.plan(goal.id, { ...next, replaceManualPlan: true, planner: agent, agent });
    expect(routing.previewRouting).not.toHaveBeenCalled();
    expect(result).toMatchObject({ previousVersion: 1, plan: { version: 2 }, recommendations: [{ stepId: "b", manual: true }] });
    expect(result.plan.steps[0]).toEqual(current.steps[0]);
  });

  it("fecha no reinício só a reserva de planejamento que ficou aberta", () => {
    const goal = planning();
    store.goals.reserveGoalTurn({ id: "goal-plan-x", goalId: goal.id, expectedRevision: goal.revision, estimatedTokens: 700, purpose: "planning" }, start);
    expect(() => store.goals.reserveGoalTurn({ id: "outra", goalId: goal.id, expectedRevision: goal.revision, estimatedTokens: 1 }, start)).toThrow("em execução");
    const service = planner();
    expect([service.recoverInterrupted(), service.recoverInterrupted()]).toEqual([1, 0]);
    expect(goals.get(goal.id).usage).toMatchObject({ tokens: 0, tokensComplete: false, attempts: 1, stepsWithoutProgress: 0 });
  });

  it("o motor só considera os provedores e a estratégia da meta", async () => {
    const other: AgentAdapter = { ...adapter, provider: "other", health: async () => ({ provider: "other", available: true, authenticated: true, detail: "teste" }) };
    const registry = new ProviderRegistry([
      { descriptor: descriptorOf("other", { automaticByDefault: true, affinity: { unknown: 99 } }), adapter: other },
      { descriptor: descriptorOf("sample-agent", { automaticByDefault: true, affinity: { unknown: 10 } }), adapter }
    ]);
    const executor = new ControlRoomTaskExecutor(service, new Orchestrator(registry), registry);
    const scope = { projectId: project.id, areaId: null, kind: "implementation" as const };
    expect((await executor.previewRouting(scope)).selected?.provider).toBe("other");
    const limited = await executor.previewRouting(scope, { strategy: "speed", providers: ["sample-agent"] });
    expect(limited).toMatchObject({ selected: { provider: "sample-agent" }, settings: { strategy: "speed" } });
    expect(limited.candidates?.map(({ provider }) => provider)).toEqual(["sample-agent"]);
    expect(run).not.toHaveBeenCalled();
  });
});
