import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { LocalGoalStepDispatcher } from "../src/control-room/goal-dispatcher.js";
import { GoalExecutor } from "../src/control-room/goal-executor.js";
import { LocalGoalPlanService } from "../src/control-room/goal-plans.js";
import { LocalGoalService } from "../src/control-room/goals.js";
import { ProjectAreas } from "../src/control-room/project-areas.js";
import type { ControlRoomTaskExecutor } from "../src/control-room/task-executor.js";
import { taskKinds, type AgentAdapter, type AgentRunRequest, type AgentRunResult, type ProviderQuotaSignal } from "../src/core/contracts.js";
import { ControlRoomService } from "../src/core/control-room-service.js";
import type { LocalProject } from "../src/core/control-room.js";
import { NotStartedError } from "../src/core/errors.js";
import type { GoalStepDefinition } from "../src/core/goal-plan-types.js";
import { ProviderRegistry } from "../src/core/provider-registry.js";
import type { RoutingPreview } from "../src/core/routing-intelligence-types.js";
import { SqliteControlRoomStore } from "../src/persistence/sqlite-control-room-store.js";
import { descriptorOf } from "./helpers.js";

const now = new Date("2026-01-10T12:00:00.000Z");
const ids = ["first", "second"];

let home: string;
let store: SqliteControlRoomStore;
let service: ControlRoomService;
let goals: LocalGoalService;
let plans: LocalGoalPlanService;
let executor: GoalExecutor;
let dispatcher: LocalGoalStepDispatcher;
let project: LocalProject;
let areaId: string;
let signedOut: Set<string>;
let quotas: Map<string, ProviderQuotaSignal>;
let memories: Array<{ id: string; version: number }>;
let run: ReturnType<typeof vi.fn<(request: AgentRunRequest, provider: string) => Promise<AgentRunResult>>>;
let previewRouting: ReturnType<typeof vi.fn<ControlRoomTaskExecutor["previewRouting"]>>;

const answer = (change: Partial<AgentRunResult> = {}): AgentRunResult => ({ provider: "first", status: "success", response: "Resultado", durationMs: 5, usage: { total: 100 }, ...change });

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), "eleazar-despacho-"));
  await mkdir(join(home, "um", "src"), { recursive: true });
  for (const name of ["guia.md", ".env", join("src", "app.ts"), join("src", "privado.ts")]) await writeFile(join(home, "um", name), "conteúdo");
  store = new SqliteControlRoomStore(join(home, "dados", "control-room.sqlite"));
  service = new ControlRoomService(store);
  project = service.registerProject({ name: "Um", directories: [{ path: join(home, "um") }] });
  areaId = new ProjectAreas(service).create(project.id, project.directories[0]!.id, "src", "Código").id;
  signedOut = new Set();
  quotas = new Map();
  memories = [];
  run = vi.fn<(request: AgentRunRequest, provider: string) => Promise<AgentRunResult>>(async (_request, provider) => answer({ provider }));
  // The first provider still allowed, as the engine without history.
  previewRouting = vi.fn<ControlRoomTaskExecutor["previewRouting"]>(async (_scope, limits) => ({
    selected: { provider: limits!.providers[0]!, model: null }, reason: "Afinidade.", estimate: { suspended: null, recommended: null, alternative: null, quotas: [] }
  }) as unknown as RoutingPreview);
  const adapter = (provider: string): AgentAdapter => ({
    provider, supportedTasks: new Set(taskKinds), run: (request) => run(request, provider),
    health: async () => ({ provider, available: true, authenticated: true, detail: "teste" }),
    verify: async () => ({ provider, connected: true, authenticated: !signedOut.has(provider), detail: "teste", models: [{ id: "small", name: "Small" }], defaultModel: "small", checkedAt: now.toISOString() })
  });
  const registry = new ProviderRegistry(ids.map((id) => ({ descriptor: descriptorOf(id, { areaExecution: true, supportsAutonomy: true }), adapter: adapter(id) })));
  const options = { store: store.goals, service, providers: () => ids, now: () => now };
  goals = new LocalGoalService(options);
  plans = new LocalGoalPlanService({ ...options, goals });
  dispatcher = new LocalGoalStepDispatcher({ service, registry, routing: { previewRouting }, quota: (id) => quotas.get(id) ?? null, consumption: store.consumption,
    plans: store.goals, runs: store.goalRuns, memories: () => memories });
  const review = { criterionId: "ok", kind: "operator_review" as const, accepted: true, definitionVersion: 1, checkedAt: now.toISOString() };
  executor = new GoalExecutor({ goals: store.goals, runs: store.goalRuns, check: (goal, record, steps) => { plans.assertRunnable(goal, record, steps); }, dispatcher,
    verifier: { verifyStep: async () => ({ goal: [review], step: [] }), verifyGoal: async () => [review] }, now: () => now, onError: (error) => { throw error; } });
});
afterEach(async () => {
  vi.restoreAllMocks();
  store.close();
  await rm(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

const step = (id: string, change: Partial<GoalStepDefinition> = {}): GoalStepDefinition => ({
  id, title: `Etapa ${id}`, description: "Descrição", instructions: `Ler ${id}`, projectId: project.id, areaIds: [areaId], dependsOn: [], goalCriterionIds: ["ok"], criteria: [],
  suggested: null, estimates: { tokens: null, durationMinutes: null }, limits: { maxTokens: 1_000, maxDurationMinutes: 60, maxAttempts: 2 },
  permissions: { create: false, edit: false, targets: [] }, priority: "normal", ...change
});
const manual = (provider: string) => ({ suggested: { provider, model: "small" } });
function approved(steps: GoalStepDefinition[]): string {
  const draft = goals.create({ title: "Meta", objective: "Objetivo", projectId: project.id, areaIds: [], priority: "normal",
    criteria: [{ id: "ok", description: "Revisão", kind: "operator_review" }],
    limits: { deadline: "2026-01-11T12:00:00.000Z", maxTokens: 10_000, maxAttempts: 10, maxStepsWithoutProgress: 3 },
    allowedProviders: ids, routingStrategy: "balanced", autonomyProfile: "supervised" });
  const goal = plans.move(draft.id, "planning", { expectedRevision: draft.revision });
  const view = plans.save(goal.id, { expectedRevision: goal.revision, previousVersion: null, plan: { summary: "Resumo", steps } });
  plans.decide(goal.id, { expectedRevision: view.goal.revision, planVersion: 1, definitionVersion: 1, decision: "approved" });
  return goal.id;
}
async function start(id: string): Promise<void> {
  executor.start(id, { requestId: randomUUID(), expectedRevision: goals.get(id).revision, planVersion: 1, definitionVersion: 1, confirmExternal: true });
  await executor.settled(id);
}
const attempts = (id: string) => store.goalRuns.listGoalStepAttempts(id);
const recorded = () => store.consumption.list().filter(({ origin }) => origin === "goal_step");
const sent = (index = 0) => run.mock.calls[index]![0];

describe("envio restrito", () => {
  it("envia uma vez, só para leitura na Área, e registra o consumo com o id da tentativa", async () => {
    store.saveAreaAutonomy(areaId, { profile: "automatic", rules: {}, paths: [{ path: "privado.ts", access: "deny" }] });
    const id = approved([step("a")]);
    await start(id);
    expect(goals.get(id)).toMatchObject({ status: "completed", usage: { tokens: 100, attempts: 1 } });
    expect(run).toHaveBeenCalledOnce();
    const request = sent();
    expect(basename(request.cwd)).toBe("src");
    expect(request).toMatchObject({ model: "small", editPolicy: "review", autonomy: { rules: { read: "allow", create: "deny", edit: "deny" }, paths: [{ path: "privado.ts", access: "deny" }] } });
    expect(request.additionalDirectories).toBeUndefined();
    expect(request.sessionId).toBeUndefined();
    expect(request.timeoutMs).toBeGreaterThan(0);
    expect(request.timeoutMs).toBeLessThanOrEqual(3_600_000);
    expect(request.guardWrite!({ toolCallId: "t", path: "x" }, "approve")).toContain("somente de leitura");
    expect(await request.onPermission!({ sessionId: "s", toolCallId: "t", title: "Read", options: [] })).toBeNull();
    expect(request.prompt).toContain("app.ts");
    expect(request.prompt).not.toContain("privado.ts");
    expect(request.prompt).not.toContain(home);
    const [attempt] = attempts(id);
    expect(recorded()).toMatchObject([{ id: `call:${attempt!.id}`, provider: "first", model: "small", projectId: project.id, areaId, state: "completed", tokens: { total: 100 } }]);
    expect(service.listTasks()).toEqual([]);
  });

  it("uma etapa do projeto inteiro respeita o que cada Área proíbe", async () => {
    store.saveAreaAutonomy(areaId, { profile: "advanced", rules: { read: "deny" }, paths: [] });
    await start(approved([step("a", { areaIds: [] })]));
    expect(sent().autonomy!.paths).toEqual([{ path: "src", access: "deny" }]);
    expect(sent().prompt).toContain("guia.md");
    expect(sent().prompt).not.toContain("app.ts");
    expect(sent().prompt).not.toContain(".env");
  });

  it("recusa mais de uma pasta ou leitura com confirmação, sem reservar nada", async () => {
    await mkdir(join(home, "um", "docs"));
    const other = new ProjectAreas(service).create(project.id, project.directories[0]!.id, "docs", "Docs").id;
    const id = approved([step("a", { areaIds: [areaId, other] })]);
    await start(id);
    expect(goals.get(id)).toMatchObject({ status: "paused", statusReason: expect.stringContaining("mais de uma pasta") });
    expect(attempts(id)).toEqual([]);
    store.saveAreaAutonomy(areaId, { profile: "advanced", rules: { read: "ask" }, paths: [] });
    const asks = approved([step("a")]);
    await start(asks);
    expect(goals.get(asks)).toMatchObject({ status: "paused", statusReason: expect.stringContaining("sem confirmação") });
    expect(run).not.toHaveBeenCalled();
  });

  it("o escopo é conferido de novo até o envio", async () => {
    run.mockImplementationOnce(async (request) => {
      expect(() => { request.assertAreaScope!(); }).not.toThrow();
      store.saveAreaAutonomy(areaId, { profile: "advanced", rules: { read: "deny" }, paths: [] });
      expect(() => { request.assertAreaScope!(); }).toThrow();
      return answer({ status: "error", response: "", usage: undefined as never, notStarted: true });
    });
    const id = approved([step("a")]);
    await start(id);
    expect(attempts(id)).toMatchObject([{ state: "not_sent", tokens: null }]);
    expect(goals.get(id).usage.attempts).toBe(0);
  });

  it("não envia segredo nem memória que não foi aprovada", async () => {
    const at = now.toISOString();
    const memory = (id: string, status: "approved" | "pending") => ({ id, projectId: project.id, areaId, kind: "decision" as const, text: `Texto ${id}`, status, version: 1, createdAt: at, updatedAt: at,
      sources: [{ conversationId: "c", coordinationId: "k", runId: "r", revision: 1, subtaskId: "s", title: "t", files: [] }] });
    store.createProjectMemories([memory("m1", "approved"), memory("m2", "approved"), memory("m3", "pending")]);
    const id = approved([step("a")]);
    memories = [{ id: "m3", version: 1 }];
    await start(id);
    expect(run).not.toHaveBeenCalled();
    memories = [{ id: "m1", version: 1 }];
    await start(id);
    expect(sent().prompt).toContain("Texto m1");
    expect(sent().prompt).not.toContain("Texto m2");
    run.mockClear();
    const secret = approved([step("a")]);
    vi.spyOn(store, "getProjectMemory").mockReturnValue({ ...memory("m1", "approved"), text: `ghp_${"a".repeat(24)}` });
    await start(secret);
    expect(run).not.toHaveBeenCalled();
  });
});

describe("escolha do agente", () => {
  it("o automático passa ao próximo só pela verificação, sem enviar", async () => {
    signedOut.add("first");
    const id = approved([step("a")]);
    await start(id);
    expect(previewRouting.mock.calls.map(([, limits]) => limits)).toEqual([{ strategy: "balanced", providers: ids }, { strategy: "balanced", providers: ["second"] }]);
    expect(attempts(id)).toMatchObject([{ provider: "second", state: "completed" }]);
    expect(run).toHaveBeenCalledOnce();
  });

  it("um agente sem cota nem chega ao motor", async () => {
    quotas.set("first", { usedPercent: 100, source: "account" });
    await start(approved([step("a")]));
    expect(previewRouting.mock.calls[0]![1]!.providers).toEqual(["second"]);
  });

  it("a escolha manual nunca é trocada", async () => {
    signedOut.add("first");
    const id = approved([step("a", manual("first"))]);
    await start(id);
    expect(goals.get(id)).toMatchObject({ status: "paused", statusReason: expect.stringContaining("não será trocado") });
    expect(previewRouting).not.toHaveBeenCalled();
    expect(run).not.toHaveBeenCalled();
  });

  it("depois de um envio provado como não iniciado, só um novo início tenta outro agente", async () => {
    run.mockResolvedValueOnce(answer({ status: "error", response: "", usage: undefined as never, notStarted: true }));
    const id = approved([step("a")]);
    await start(id);
    expect(run).toHaveBeenCalledOnce();
    expect(goals.get(id)).toMatchObject({ status: "paused", usage: { tokens: 0, attempts: 0 } });
    await start(id);
    expect(attempts(id)).toMatchObject([{ provider: "first", state: "not_sent" }, { provider: "second", state: "completed" }]);
  });
});

describe("resultado e contexto", () => {
  it("cobra falhas com o uso informado e não repassa o erro do provedor", async () => {
    run.mockResolvedValueOnce(answer({ status: "error", error: "C:/segredo", usage: { total: 40 }, notStarted: true }));
    const id = approved([step("a")]);
    await start(id);
    expect(attempts(id)).toMatchObject([{ state: "failed", tokens: 40, durationMs: 5 }]);
    expect(goals.get(id).usage).toMatchObject({ tokens: 40, attempts: 1, stepsWithoutProgress: 1 });
    expect(recorded()).toMatchObject([{ state: "failed", tokens: { total: 40 } }]);
    expect(JSON.stringify([attempts(id), goals.history(id)])).not.toContain("segredo");
  });

  it("só NotStartedError prova que nada saiu", async () => {
    run.mockRejectedValueOnce(new NotStartedError("recusado")).mockRejectedValueOnce(new Error("caiu"));
    const id = approved([step("a", manual("first"))]);
    await start(id);
    await start(id);
    expect(attempts(id)).toMatchObject([{ state: "not_sent" }, { state: "failed", tokens: null, estimatedTokens: 1_000 }]);
    expect(goals.get(id).usage).toMatchObject({ attempts: 1, tokensComplete: false });
  });

  it("uma resposta vazia não conta como etapa respondida", async () => {
    run.mockResolvedValueOnce(answer({ response: " " }));
    const id = approved([step("a")]);
    await start(id);
    expect(attempts(id)).toMatchObject([{ state: "failed", tokens: 100 }]);
  });

  it("a pausa interrompe o turno e registra o que foi usado", async () => {
    run.mockImplementationOnce((request) => new Promise((resolve) => {
      request.signal!.addEventListener("abort", () => { resolve(answer({ status: "error", response: "", usage: { total: 30 } })); }, { once: true });
    }));
    const id = approved([step("a")]);
    const work = start(id);
    await vi.waitFor(() => { expect(run).toHaveBeenCalledOnce(); });
    executor.pause(id);
    await work;
    expect(attempts(id)).toMatchObject([{ state: "interrupted", tokens: 30 }]);
    expect(recorded()).toMatchObject([{ state: "cancelled", tokens: { total: 30 } }]);
  });

  it("o orçamento local recusa antes do envio e a reserva é sempre liberada", async () => {
    const release = vi.fn();
    const reserve = vi.spyOn(store, "reserveBudget").mockReturnValueOnce({ refusal: "Sem margem.", serial: false }).mockReturnValue({ refusal: null, serial: false, release });
    const id = approved([step("a", manual("first"))]);
    await start(id);
    expect(run).not.toHaveBeenCalled();
    expect(recorded()).toEqual([]);
    expect(attempts(id)).toMatchObject([{ state: "not_sent", failure: "Sem margem." }]);
    run.mockRejectedValueOnce(new Error("caiu"));
    await start(id);
    expect(reserve).toHaveBeenLastCalledWith({ origin: "goal_step", provider: "first", model: "small", projectId: project.id });
    expect(release).toHaveBeenCalledOnce();
  });

  it("a resposta para o operador é limitada e retida quando parece ter um segredo", async () => {
    // The credential crosses the cut, so the kept part alone would not show it.
    run.mockResolvedValueOnce(answer({ response: "x".repeat(12_001) })).mockResolvedValueOnce(answer({ response: `${"x ".repeat(5_998)}ghp_${"a".repeat(24)}` }));
    const read = async () => {
      const id = approved([step("a")]);
      await start(id);
      return dispatcher.answer(attempts(id)[0]!.id);
    };
    expect(await read()).toMatchObject({ state: "available", text: "x".repeat(12_000), truncated: true });
    expect(await read()).toMatchObject({ state: "withheld", text: null });
    expect(dispatcher.answer("ausente")).toMatchObject({ state: "unavailable", text: null });
  });

  it("um cancelamento durante o turno bloqueia as leituras seguintes", async () => {
    const id = approved([step("a")]);
    run.mockImplementationOnce(async (request) => {
      goals.cancel(id, goals.get(id).revision);
      expect(() => { request.assertAreaScope!(); }).toThrow("saiu da execução");
      return answer();
    });
    await start(id);
    expect(goals.get(id)).toMatchObject({ status: "cancelled", usage: { tokens: 100 } });
  });

  it("a resposta anterior só segue para o mesmo agente no mesmo escopo", async () => {
    run.mockImplementation(async (_request, provider) => answer({ provider, response: "ACHADO_ANTERIOR" }));
    await start(approved([step("a", manual("first")), step("b", { ...manual("first"), dependsOn: ["a"] }), step("c", { ...manual("second"), dependsOn: ["b"] })]));
    expect(run).toHaveBeenCalledTimes(3);
    expect(sent(1).prompt).toContain("ACHADO_ANTERIOR");
    expect(sent(2).prompt).not.toContain("ACHADO_ANTERIOR");
    expect(sent(2).prompt).toContain("Etapa b");
  });
});
