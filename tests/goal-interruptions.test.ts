import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { createGoalExecution, type GoalExecution } from "../src/control-room/goal-execution.js";
import { LocalGoalPlanService } from "../src/control-room/goal-plans.js";
import type { AccountAvailability } from "../src/control-room/goal-quota-resume.js";
import { LocalGoalService } from "../src/control-room/goals.js";
import { taskKinds, type AgentAdapter, type AgentRunRequest, type AgentRunResult, type ProviderQuotaSignal } from "../src/core/contracts.js";
import { ControlRoomService } from "../src/core/control-room-service.js";
import type { LocalProject } from "../src/core/control-room.js";
import { ProviderRegistry } from "../src/core/provider-registry.js";
import { SqliteControlRoomStore } from "../src/persistence/sqlite-control-room-store.js";
import { descriptorOf } from "./helpers.js";

const begin = Date.parse("2026-01-10T12:00:00.000Z");
const hour = 3_600_000;
const provider = "sample-agent";

let home: string;
let store: SqliteControlRoomStore;
let service: ControlRoomService;
let goals: LocalGoalService;
let plans: LocalGoalPlanService;
let execution: GoalExecution;
let project: LocalProject;
let now: Date;
let issue: string | null;
let signal: ProviderQuotaSignal | null;
let account: AccountAvailability | null;
/** The simulated agent. No provider is ever started. */
let run: ReturnType<typeof vi.fn<(request: AgentRunRequest) => Promise<AgentRunResult>>>;

const answer = (change: Partial<AgentRunResult> = {}): AgentRunResult => ({ provider, status: "success", response: "Feito", durationMs: 5, usage: { total: 100 }, ...change });
const failure = (change: Partial<AgentRunResult>): AgentRunResult => ({ provider, status: "error", response: "", durationMs: 5, ...change });
const noCredits = { hasCredits: false, unlimited: false, balance: null };
const usage = (usedPercent: number, resetAt: number | null = null): AccountAvailability =>
  ({ windows: [{ name: "conta", usedPercent, resetAt: resetAt === null ? null : new Date(resetAt).toISOString(), durationMinutes: 300 }], credits: noCredits });

function connect(): void {
  service = new ControlRoomService(store);
  const adapter: AgentAdapter = { provider, supportedTasks: new Set(taskKinds), run: (request) => run(request),
    health: async () => ({ provider, available: true, authenticated: true, detail: "teste" }),
    verify: async () => ({ provider, connected: true, authenticated: true, detail: "teste", models: [{ id: "small", name: "Small" }], defaultModel: "small", checkedAt: now.toISOString() }) };
  const options = { store: store.goals, service, providers: () => [provider], now: () => now };
  goals = new LocalGoalService(options);
  plans = new LocalGoalPlanService({ ...options, goals });
  execution = createGoalExecution({ goals, plans, store: store.goals, runs: store.goalRuns, service,
    registry: new ProviderRegistry([{ descriptor: descriptorOf(provider, { areaExecution: true, supportsAutonomy: true }), adapter }]),
    consumption: store.consumption, quota: () => signal, routing: { previewRouting: async () => { throw new Error("não usado"); } },
    sendIssue: () => issue, availability: async () => account, tickMs: 5, now: () => now });
}

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), "eleazar-interrupcoes-"));
  await mkdir(join(home, "um"));
  await writeFile(join(home, "um", "guia.md"), "conteúdo");
  now = new Date(begin);
  issue = null;
  signal = null;
  account = null;
  run = vi.fn<(request: AgentRunRequest) => Promise<AgentRunResult>>(async () => answer());
  store = new SqliteControlRoomStore(join(home, "dados", "control-room.sqlite"));
  connect();
  project = service.registerProject({ name: "Um", directories: [{ path: join(home, "um") }] });
});
afterEach(async () => {
  execution.quotaResume.close();
  await execution.executor.closeAll();
  store.close();
  await rm(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

function approved(change: object = {}): string {
  const draft = goals.create({ title: "Meta", objective: "Objetivo", projectId: project.id, areaIds: [], priority: "normal",
    criteria: [{ id: "guia", description: "Guia", kind: "file", directoryId: null, path: "guia.md", expectation: "exists" }],
    limits: { deadline: new Date(begin + 24 * hour).toISOString(), maxTokens: 10_000, maxAttempts: 10, maxStepsWithoutProgress: 3 },
    allowedProviders: [provider], routingStrategy: "balanced", autonomyProfile: "supervised", ...change });
  const { revision } = plans.move(draft.id, "planning", { expectedRevision: draft.revision });
  const view = plans.save(draft.id, { expectedRevision: revision, previousVersion: null, plan: { summary: "Resumo", steps: [{
    id: "a", title: "Etapa a", description: "Descrição", instructions: "Ler o guia", projectId: project.id, areaIds: [], dependsOn: [], goalCriterionIds: ["guia"], criteria: [],
    suggested: { provider, model: "small" }, estimates: { tokens: null, durationMinutes: null }, limits: { maxTokens: 1_000, maxDurationMinutes: 60, maxAttempts: 3 },
    permissions: { create: false, edit: false, targets: [] }, priority: "normal" }] } });
  plans.decide(draft.id, { expectedRevision: view.goal.revision, planVersion: 1, definitionVersion: 1, decision: "approved" });
  return draft.id;
}
const versions = (id: string) => ({ expectedRevision: goals.get(id).revision, planVersion: 1, definitionVersion: 1, confirmExternal: true });
const request = (id: string, change: object = {}) => ({ requestId: randomUUID(), ...versions(id), ...change });
async function start(id: string, change: object = {}): Promise<void> {
  execution.controls.start(id, request(id, change));
  await execution.executor.settled(id);
}
async function resume(id: string): Promise<void> {
  execution.controls.resume(id, request(id, { confirmResume: true }));
  await execution.executor.settled(id);
}
const attempts = (id: string) => store.goalRuns.listGoalStepAttempts(id);
/** Behaves like a turn that ends when the host interrupts it. */
const untilAborted = (result: AgentRunResult) => (current: AgentRunRequest) => new Promise<AgentRunResult>((resolve) => {
  current.signal!.addEventListener("abort", () => { resolve(result); }, { once: true });
});

describe("suspensão e conectividade", () => {
  it("pausa o turno, e só uma retomada explícita envia de novo", async () => {
    run.mockImplementationOnce(untilAborted(failure({ unprompted: true })));
    const id = approved();
    execution.controls.start(id, request(id));
    await vi.waitFor(() => { expect(run).toHaveBeenCalledOnce(); });
    execution.interrupt("O computador foi suspenso.");
    await execution.executor.settled(id);
    expect(goals.get(id)).toMatchObject({ status: "paused", statusReason: "O computador foi suspenso.", usage: { attempts: 0 } });
    // The prompt never left, so nothing is uncertain.
    expect(attempts(id)).toMatchObject([{ state: "not_sent" }]);
    expect(run).toHaveBeenCalledOnce();
    await resume(id);
    expect(goals.get(id).status).toBe("completed");
  });

  it("um envio cortado sem prova continua incerto e não se repete", async () => {
    run.mockImplementationOnce(untilAborted(failure({})));
    const id = approved();
    execution.controls.start(id, request(id));
    await vi.waitFor(() => { expect(run).toHaveBeenCalledOnce(); });
    execution.interrupt("O computador foi suspenso.");
    await execution.executor.settled(id);
    expect(attempts(id)).toMatchObject([{ state: "interrupted", tokens: null }]);
    expect(() => execution.controls.resume(id, request(id, { confirmResume: true }))).toThrow("não será repetido");
  });

  it("sem rede nada é enviado, e a volta dela não retoma sozinha", async () => {
    issue = "Sem conexão de rede.";
    const id = approved();
    await start(id);
    expect(goals.get(id)).toMatchObject({ status: "paused", statusReason: "Sem conexão de rede." });
    expect(attempts(id)).toEqual([]);
    issue = null;
    await new Promise((resolve) => { setTimeout(resolve, 30); });
    expect(goals.get(id).status).toBe("paused");
    expect(run).not.toHaveBeenCalled();
    await resume(id);
    expect(goals.get(id).status).toBe("completed");
  });
});

describe("espera por uma vaga", () => {
  it.each<[string, () => void, string]>([
    ["a rede caiu", () => { issue = "Sem conexão de rede."; }, "Sem conexão"],
    ["a política mudou", () => { store.saveAutonomy(project.id, { profile: "advanced", rules: { read: "deny" }, paths: [] }); }, "política"],
    ["a cota acabou", () => { signal = { usedPercent: 100, source: "account" }; }, "sem cota"],
    ["o orçamento acabou", () => { vi.spyOn(store, "budgetRefusal").mockReturnValue("Orçamento atingido."); }, "Orçamento atingido"]
  ])("não envia quando %s", async (_name, change, reason) => {
    run.mockImplementationOnce(async (current) => {
      expect(() => { current.assertCurrentPolicy!(); }).not.toThrow();
      change();
      expect(() => { current.assertCurrentPolicy!(); }).toThrow(reason);
      return failure({ notStarted: true });
    });
    const id = approved();
    await start(id);
    expect(attempts(id)).toMatchObject([{ state: "not_sent", failure: expect.stringContaining(reason) }]);
    expect(goals.get(id)).toMatchObject({ status: "paused", usage: { attempts: 0 } });
    vi.restoreAllMocks();
  });

  it("o prazo que vence na fila encerra a meta", async () => {
    run.mockImplementationOnce(async (current) => {
      now = new Date(begin + 25 * hour);
      expect(() => { current.assertCurrentPolicy!(); }).toThrow("prazo");
      return failure({ notStarted: true });
    });
    const id = approved();
    await start(id);
    expect(goals.get(id)).toMatchObject({ status: "expired", usage: { attempts: 0 } });
  });
});

describe("relógio e prazo", () => {
  async function pausedGoal(): Promise<string> {
    issue = "Sem conexão de rede.";
    const id = approved();
    await start(id);
    issue = null;
    return id;
  }

  it("interrompe o turno quando o prazo passa durante uma suspensão", async () => {
    run.mockImplementationOnce(untilAborted(answer({ status: "error", response: "" })));
    const id = approved();
    execution.controls.start(id, request(id));
    await vi.waitFor(() => { expect(run).toHaveBeenCalledOnce(); });
    now = new Date(begin + 25 * hour);
    await execution.executor.settled(id);
    expect(goals.get(id)).toMatchObject({ status: "expired", usage: { tokens: 100 } });
  });

  it("uma meta vencida não volta, nem com o relógio atrasado ou depois de um reinício", async () => {
    const [id, other] = [await pausedGoal(), await pausedGoal()];
    now = new Date(begin + 25 * hour);
    expect(() => execution.controls.resume(id, request(id, { confirmResume: true }))).toThrow("prazo");
    expect(goals.get(id).status).toBe("expired");
    expect([execution.executor.expireOverdue(), execution.executor.expireOverdue()]).toEqual([1, 0]);
    expect(goals.get(other).status).toBe("expired");

    now = new Date(begin);
    store.close();
    store = new SqliteControlRoomStore(join(home, "dados", "control-room.sqlite"));
    connect();
    execution.executor.recoverInterrupted();
    for (const goalId of [id, other]) expect(() => execution.controls.resume(goalId, request(goalId, { confirmResume: true }))).toThrow();
    expect(run).not.toHaveBeenCalled();
  });

  it("recusa o início com o relógio atrás do último registro", async () => {
    now = new Date(begin + 2 * hour);
    const id = await pausedGoal();
    now = new Date(begin);
    expect(() => execution.controls.resume(id, request(id, { confirmResume: true }))).toThrow("relógio");
    now = new Date(begin + 2 * hour);
    await resume(id);
    expect(goals.get(id).status).toBe("completed");
  });

  it("não encerra metas que ainda têm prazo", async () => {
    const id = await pausedGoal();
    expect(execution.executor.expireOverdue()).toBe(0);
    expect(goals.get(id).status).toBe("paused");
  });
});

describe("retomada após a cota", () => {
  /** Paused before anything was sent, because the account has no quota. */
  async function exhausted(change: object = {}, begun: object = {}): Promise<string> {
    signal = { usedPercent: 100, source: "account" };
    account = usage(100, now.getTime() + hour);
    const id = approved(change);
    await start(id, begun);
    expect(goals.get(id)).toMatchObject({ status: "paused", statusReason: expect.stringContaining("sem cota") });
    return id;
  }
  const authorization = (id: string, change: object = {}) =>
    ({ ...versions(id), confirmAttended: true, confirmQuotaResume: true, expiresAt: new Date(now.getTime() + 5 * hour).toISOString(), ...change });
  const authorize = (id: string, change: object = {}) => execution.quotaResume.grant(id, authorization(id, change));
  function renew(): void {
    now = new Date(now.getTime() + hour + 60_000);
    signal = { usedPercent: 5, source: "account" };
    account = usage(5);
  }
  async function settle(id: string): Promise<void> {
    await execution.quotaResume.check();
    // The timer may be in the middle of another pass.
    await vi.waitFor(() => { expect(execution.quotaResume.view(id).state).not.toBe("waiting"); });
    await execution.executor.settled(id);
  }

  it("sem autorização, a volta da cota não retoma nada", async () => {
    const id = await exhausted();
    renew();
    await execution.quotaResume.check();
    expect(goals.get(id).status).toBe("paused");
    expect(execution.quotaResume.view(id).state).toBe("none");
    expect(run).not.toHaveBeenCalled();
  });

  it("retoma uma única vez quando a conta confirma a cota", async () => {
    const id = await exhausted();
    expect(await authorize(id)).toMatchObject({ state: "waiting", provider, nextCheckAt: new Date(begin + hour).toISOString() });
    await execution.quotaResume.check();
    expect(run).not.toHaveBeenCalled();
    renew();
    await settle(id);
    expect(run).toHaveBeenCalledOnce();
    expect(execution.quotaResume.view(id)).toMatchObject({ state: "resumed", runId: store.goalRuns.listGoalRuns(id).at(-1)!.id });
    expect(goals.get(id).status).toBe("completed");
  });

  it("o horário de renovação não basta: a conta precisa confirmar", async () => {
    const id = await exhausted();
    await authorize(id);
    now = new Date(begin + hour + 60_000);
    await execution.quotaResume.check();
    account = null;
    now = new Date(now.getTime() + hour);
    await execution.quotaResume.check();
    expect(execution.quotaResume.view(id).state).toBe("waiting");
    expect(run).not.toHaveBeenCalled();
  });

  it("não entra em ciclo: parar de novo por falta de cota exige outra autorização", async () => {
    const id = await exhausted();
    await authorize(id);
    renew();
    run.mockImplementationOnce(async () => { signal = { usedPercent: 100, source: "account" }; return failure({ notStarted: true }); });
    await settle(id);
    expect(goals.get(id).status).toBe("paused");
    renew();
    await execution.quotaResume.check();
    expect(run).toHaveBeenCalledOnce();
    expect(store.goalRuns.listGoalRuns(id)).toHaveLength(2);
  });

  it("recusa créditos extras, conta desconhecida, cota já disponível e confirmações ausentes", async () => {
    const id = await exhausted();
    const spent = account!;
    for (const [reading, text] of [
      [null, "não informa"], [{ ...spent, credits: null }, "créditos"], [{ ...spent, credits: { ...noCredits, hasCredits: true } }, "créditos"], [usage(10), "tem cota"]
    ] as const) {
      account = reading;
      await expect(authorize(id), text).rejects.toThrow(text);
    }
    account = spent;
    for (const change of [{ confirmAttended: undefined }, { confirmQuotaResume: false }, { confirmExternal: false }, { extra: 1 }]) {
      await expect(authorize(id, change), JSON.stringify(change)).rejects.toMatchObject({ statusCode: 400 });
    }
    for (const change of [{ expiresAt: new Date(begin + 7 * hour).toISOString() }, { expiresAt: new Date(begin).toISOString() }, { expectedRevision: 1 }, { planVersion: 2 }]) {
      await expect(authorize(id, change), JSON.stringify(change)).rejects.toMatchObject({ statusCode: 409 });
    }
    expect(execution.quotaResume.view(id).state).toBe("none");
  });

  it("créditos que aparecem durante a espera encerram a autorização", async () => {
    const id = await exhausted();
    await authorize(id);
    renew();
    account = { ...account!, credits: { ...noCredits, unlimited: true } };
    await settle(id);
    expect(execution.quotaResume.view(id)).toMatchObject({ state: "ended", reason: expect.stringContaining("créditos") });
    expect(run).not.toHaveBeenCalled();
  });

  it("não aceita uma etapa com resultado incerto", async () => {
    run.mockResolvedValueOnce(failure({}));
    const id = approved();
    await start(id);
    account = usage(100, begin + hour);
    await expect(authorize(id)).rejects.toThrow("decisão sua");
  });

  it("a Madrugada continua sem retomada sozinha", async () => {
    const id = await exhausted({ autonomyProfile: "automatic", permissions: { preset: "night" } }, { confirmAttended: true });
    await expect(authorize(id)).rejects.toThrow("sem acompanhamento está desligada");
  });

  it.each<[string, (id: string) => void]>([
    ["suspensão ou mudança do relógio", () => { execution.interrupt("O computador foi suspenso."); }],
    ["cancelamento da autorização", (id) => { execution.quotaResume.revoke(id); }],
    ["cancelamento da meta", (id) => { goals.cancel(id, goals.get(id).revision); }],
    ["fim da autorização", () => { now = new Date(begin + 6 * hour); }],
    ["fim do prazo", () => { now = new Date(begin + 25 * hour); }]
  ])("termina com %s", async (_name, change) => {
    const id = await exhausted();
    await authorize(id);
    change(id);
    signal = null;
    account = usage(5);
    await settle(id);
    expect(execution.quotaResume.view(id).state).toBe("ended");
    expect(run).not.toHaveBeenCalled();
  });

  it("espera a rede voltar", async () => {
    const id = await exhausted();
    await authorize(id);
    issue = "Sem conexão de rede.";
    renew();
    await execution.quotaResume.check();
    expect(execution.quotaResume.view(id).state).toBe("waiting");
    issue = null;
    await settle(id);
    expect(goals.get(id).status).toBe("completed");
  });

  it("um reinício apaga a autorização", async () => {
    const id = await exhausted();
    await authorize(id);
    execution.quotaResume.close();
    await execution.executor.closeAll();
    store.close();
    store = new SqliteControlRoomStore(join(home, "dados", "control-room.sqlite"));
    connect();
    expect(execution.executor.recoverInterrupted()).toBe(0);
    renew();
    await execution.quotaResume.check();
    expect(execution.quotaResume.view(id).state).toBe("none");
    expect(goals.get(id).status).toBe("paused");
    expect(run).not.toHaveBeenCalled();
  });
});
