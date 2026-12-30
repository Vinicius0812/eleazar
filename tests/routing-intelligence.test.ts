import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import Database from "better-sqlite3";
import { afterEach, describe, expect, it, vi } from "vitest";

import { createControlRoomServer } from "../src/control-room/local-api.js";
import { createLocalControlRoomService } from "../src/control-room/local-service.js";
import { ProjectAreas } from "../src/control-room/project-areas.js";
import { ControlRoomTaskExecutor } from "../src/control-room/task-executor.js";
import type { AgentAdapter, AgentRunRequest, ProviderQuotaSignal, TaskKind } from "../src/core/contracts.js";
import { Orchestrator } from "../src/core/orchestrator.js";
import { accountReading, currentQuota, needsReading } from "../src/core/quota-windows.js";
import { estimateFigure, estimateOption } from "../src/core/routing-estimate.js";
import { budgetReserved, parseRoutingSettings, rankRouting, type RoutingEntry } from "../src/core/routing-intelligence.js";
import {
  defaultRoutingSettings, type FeedbackRating, type RoutingAssumption, type RoutingEvidence, type RoutingRecord, type RoutingSettings, type RoutingSimulationInput, type RoutingStrategy
} from "../src/core/routing-intelligence-types.js";
import { assumedQuota } from "../src/core/routing-simulation.js";
import { SqliteControlRoomStore } from "../src/persistence/sqlite-control-room-store.js";
import { acpRegistry, downgradeToUnversioned, preferences } from "./helpers.js";

const entry = (model: string, facts: Partial<RoutingEvidence>, extra: Partial<RoutingEntry> = {}): RoutingEntry => ({
  provider: "claude", model, affinity: 50, exclusion: null,
  evidence: [1, 2, 3].map((index) => ({ executionId: `${model}${index}`, provider: "claude", model, status: "completed", durationMs: 1_000, tokens: 100, rating: null, ...facts })),
  capacity: { quotaPercent: null, dailyTokenBudget: null, todayTokens: 0, reserved: 0, limit: 2 }, ...extra
});

/** What version 1 saved, without the newer criteria. */
const legacySettings = { strategy: "balanced", weights: { success: 30, quality: 25, usage: 20, duration: 15, availability: 10 }, minSamples: 3, periodDays: 90 } as const;
const noWeights = { success: 0, quality: 0, usage: 0, duration: 0, availability: 0, cost: 0, reset: 0, affinity: 0, rework: 0 };
const only = (weights: Partial<typeof noWeights>): RoutingSettings => ({ ...defaultRoutingSettings, strategy: "custom", weights: { ...noWeights, ...weights } });
const usd = (amount: number) => ({ amount, currency: "USD", billing: "api" as const });

describe("nota do histórico", () => {
  it("mantém a nota de uma configuração antiga, tira o critério sem dados e trata ausência parcial como neutra", () => {
    const legacy = parseRoutingSettings(legacySettings);
    expect(legacy.weights).toEqual({ ...noWeights, ...legacySettings.weights });
    const { weights, ignored, participants } = rankRouting(legacy, [entry("b", { tokens: 200, cost: usd(1), repeated: true }), entry("a", { cost: usd(9) })]);
    expect(weights).toEqual({ ...noWeights, success: 40, usage: 26.67, duration: 20, availability: 13.33 });
    expect(ignored).toEqual([{ criterion: "quality", reason: "no_data" }]);
    expect(participants.map(({ model, score }) => [model, score])).toEqual([["a", 92], ["b", 78.73]]);
    expect(participants[0]!.indicators.quality).toEqual({ value: null, samples: 0, score: 50, contribution: 0 });

    const partial = rankRouting(defaultRoutingSettings, [entry("a", { tokens: null }), entry("b", {})]).participants;
    expect(partial.find(({ model }) => model === "a")!.indicators.usage).toMatchObject({ value: null, samples: 0, score: 50 });
  });

  it("compara custos só na mesma moeda e cobrança e não trata custo desconhecido como zero", () => {
    const rank = (...entries: RoutingEntry[]) => rankRouting(only({ cost: 10, success: 1 }), entries);
    const { participants } = rank(entry("caro", { cost: usd(0.04) }), entry("barato", { cost: usd(0.01) }), entry("sem", { cost: null }));
    expect(participants.map(({ model, indicators }) => [model, indicators.cost.score])).toEqual([["barato", 100], ["sem", 50], ["caro", 25]]);
    expect(participants[0]!.indicators.cost).toMatchObject({ value: 0.01, unit: { currency: "USD", billing: "api" } });

    const mixed = rank(entry("a", { cost: usd(1) }), entry("b", { cost: { ...usd(1), currency: "BRL" } }));
    expect(mixed.weights.cost).toBe(0);
    expect(mixed.ignored).toEqual([{ criterion: "cost", reason: "mixed_costs" }]);
    expect(mixed.participants[0]!.indicators.cost.value).toBeNull();
  });

  it("usa a cota conhecida com o tempo até a renovação, sem presumir livre a desconhecida", () => {
    const capacity = (quotaPercent: number | null, quotaResetMs: number | null) => ({ capacity: { quotaPercent, quotaResetMs, dailyTokenBudget: null, todayTokens: 0, reserved: 0, limit: 2 } });
    const day = 86_400_000;
    const { participants } = rankRouting(only({ reset: 1, availability: 1 }), [
      entry("longe", {}, capacity(70, 7 * day)), entry("logo", {}, capacity(70, 0.7 * day)), entry("sem", {}, capacity(null, null))]);
    const scores = Object.fromEntries(participants.map(({ model, indicators }) => [model, [indicators.availability.score, indicators.reset.score]]));
    expect(scores).toEqual({ longe: [30, 30], logo: [30, 93], sem: [50, 50] });
    expect(rankRouting(only({ reset: 1, success: 1 }), [entry("a", {}), entry("b", {})]).ignored).toEqual([{ criterion: "reset", reason: "no_data" }]);
  });

  it("considera a afinidade declarada e o retrabalho", () => {
    const { participants } = rankRouting(only({ affinity: 1, rework: 1 }), [
      entry("a", { repeated: true }, { declaredAffinity: 80 }), entry("b", { repeated: false }, { declaredAffinity: 60 }), entry("c", { rating: "rework" })]);
    const scores = Object.fromEntries(participants.map(({ model, indicators }) => [model, [indicators.affinity.score, indicators.rework.score]]));
    expect(scores).toEqual({ a: [80, 20], b: [60, 80], c: [50, 20] });
  });

  it("aplica as estratégias e desempata sempre na mesma ordem", () => {
    const entries = [entry("a", { rating: "poor", durationMs: 10_000 }), entry("b", { rating: "excellent", tokens: 1_000 })];
    const winner = (strategy: RoutingStrategy) => rankRouting({ ...defaultRoutingSettings, strategy }, entries).participants[0]!.model;
    expect((["balanced", "economy", "performance", "speed"] as const).map(winner)).toEqual(["b", "a", "b", "b"]);
    const free = { quotaPercent: 10, dailyTokenBudget: null, todayTokens: 0, reserved: 0, limit: 2 };
    const spent = [entry("a", { rating: "excellent" }, { capacity: { ...free, quotaPercent: 60 } }), entry("b", { rating: "poor" }, { capacity: free })];
    expect((["balanced", "quota"] as const).map((strategy) => rankRouting({ ...defaultRoutingSettings, strategy }, spent).participants[0]!.model)).toEqual(["a", "b"]);

    const tied = [entry("z", {}), entry("c", {}, { affinity: 40 }), entry("d", {})];
    for (const order of [tied, [...tied].reverse()]) expect(rankRouting(defaultRoutingSettings, order).participants.map(({ model }) => model)).toEqual(["d", "z", "c"]);
  });

  it("projeta o orçamento com as reservas e penaliza a cota perto do limite", () => {
    const [free, busy] = rankRouting(defaultRoutingSettings, [
      entry("a", {}, { capacity: { quotaPercent: 70, dailyTokenBudget: 1_000, todayTokens: 700, reserved: 1, limit: 2 } }), entry("b", {})]).participants;
    expect(free!.model).toBe("b");
    expect(busy).toMatchObject({ quotaPercent: 90, note: "Cota prevista em 90%: -40 pontos.", indicators: { availability: { score: 10 } } });
  });

  it("usa o orçamento mais apertado e respeita a reserva antes do bloqueio", () => {
    const budgets = [{ used: 100, limit: 10_000, blockAt: 9_000, resetMs: 1 }, { used: 700, limit: 1_000, blockAt: 900, resetMs: 5_000 }];
    const capacity = { quotaPercent: 20, dailyTokenBudget: null, todayTokens: 0, reserved: 1, limit: 3, budgets };
    const busy = entry("a", {}, { capacity });
    expect(rankRouting(defaultRoutingSettings, [busy, entry("b", {})]).participants.find(({ model }) => model === "a")).toMatchObject({ quotaPercent: 90, indicators: { reset: { value: 5_000 } } });
    expect(budgetReserved(capacity, busy.evidence)).toBe(false);
    expect(budgetReserved({ ...capacity, reserved: 2 }, busy.evidence)).toBe(true);
    expect(budgetReserved({ ...capacity, reserved: 2 }, [])).toBe(false);
  });

  it("não presume saldo renovado nem usa leitura velha sem renovação conhecida", () => {
    const at = Date.parse("2026-12-30T12:00:00.000Z");
    const window = (usedPercent: number, minutes: number | null) => ({ name: "conta", usedPercent, resetAt: minutes === null ? null : new Date(at + minutes * 60_000).toISOString(), durationMinutes: null });
    const later = (minutes: number) => at + minutes * 60_000;
    const reading = accountReading([window(100, 60), window(100, 120), window(30, null)], at);
    expect(currentQuota(reading, later(30))).toMatchObject({ usedPercent: 100, resetAt: window(100, 120).resetAt, unconfirmed: false });
    expect(currentQuota(reading, later(121))).toEqual({ usedPercent: null, resetAt: null, windows: [], unconfirmed: true });
    expect(currentQuota(accountReading([window(40, 60)], at), later(61))).toMatchObject({ usedPercent: null, unconfirmed: false });
    expect([needsReading(null, at), needsReading(accountReading([window(40, 60)], at), later(5)), needsReading(reading, later(5))]).toEqual([true, false, true]);
  });

  it("estima só com amostra suficiente do mesmo provedor e modelo", () => {
    expect(estimateFigure([1, 2], 1)).toEqual({ samples: 2, needed: 3, range: null });
    expect(estimateFigure([300, 100, 200], 3)).toEqual({ samples: 3, needed: 3, range: { low: 120, typical: 200, high: 280, confidence: "low" } });
    expect(estimateFigure(Array(8).fill(100), 3).range!.confidence).toBe("medium");
    expect(estimateFigure(Array(20).fill(100), 3).range!.confidence).toBe("high");
    const evidence = [...entry("a", {}).evidence, ...entry("a", { status: "failed", tokens: 1 }).evidence, ...entry("b", { tokens: 9 }).evidence];
    expect(estimateOption({ provider: "claude", model: "a", reasons: [] }, evidence, 3)).toMatchObject({ tokens: { samples: 3, range: { typical: 100 } }, duration: { range: { typical: 1_000 } } });
    expect(estimateOption({ provider: "claude", model: null, reasons: [] }, evidence, 3).tokens).toEqual({ samples: 0, needed: 3, range: null });
  });

  it("recusa configurações incompletas ou fora dos limites", () => {
    expect(parseRoutingSettings(defaultRoutingSettings)).toEqual(defaultRoutingSettings);
    const zero = noWeights;
    for (const patch of [{ strategy: "outra" }, { weights: zero }, { weights: { success: 1 } }, { weights: { ...zero, success: 1.5 } }, { minSamples: 0 }, { periodDays: 366 }, { extra: 1 }]) {
      expect(() => parseRoutingSettings({ ...defaultRoutingSettings, ...patch })).toThrow();
    }
  });
});

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0)) await cleanup(); });

async function fixture() {
  const directory = await mkdtemp(join(await realpath(tmpdir()), "eleazar-routing-"));
  const root = join(directory, "repo");
  await mkdir(join(root, "area"), { recursive: true });
  const databasePath = join(directory, "state.sqlite");
  const store = new SqliteControlRoomStore(databasePath);
  const service = createLocalControlRoomService(store);
  const project = service.registerProject({ name: "Repo", path: root, isolation: "direct" });
  const registry = acpRegistry({}, (id) => store.getProviderPreferences(id) ?? preferences());
  const calls: Array<{ provider: string; request: AgentRunRequest }> = [];
  for (const { adapter } of registry.list()) {
    const { provider } = adapter;
    const models = ["model", "outro"].map((name) => ({ id: `${provider}-${name}`, name }));
    adapter.catalog = vi.fn(async () => ({ runtime: { path: provider, version: "1", source: "fake" }, protocolVersion: 1, settings: [], defaultModel: null, models }));
    adapter.verify = async () => ({ provider, connected: true, authenticated: true, detail: "ok", models, defaultModel: null, checkedAt: new Date().toISOString() });
    adapter.run = async (request) => {
      calls.push({ provider, request });
      return { provider, status: "success", response: "ok", durationMs: 1 };
    };
  }
  const runner = new Orchestrator(registry);
  const quotas: Record<string, ProviderQuotaSignal> = {};
  runner.router.useQuota((provider) => quotas[provider] ?? null);
  const executor = new ControlRoomTaskExecutor(service, runner, registry);
  const server = createControlRoomServer(service, executor);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  cleanups.push(async () => {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    store.close();
    await rm(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });
  const base = `http://127.0.0.1:${(server.address() as { port: number }).port}/api/control-room`;
  const get = async (path: string) => (await fetch(base + path)).json() as Promise<any>;
  const post = (path: string, body: object) => fetch(base + path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });

  function record(provider: string, model: string, facts: { status?: "completed" | "failed"; tokens?: number; seconds?: number; rating?: FeedbackRating; areaId?: string; kind?: TaskKind; daysAgo?: number; coordinationRunId?: string } = {}): string {
    const task = service.createTask({ projectId: project.id, title: "Anterior", prompt: "Implementar", kind: facts.kind ?? "implementation",
      ...(facts.areaId ? { areaId: facts.areaId } : {}), ...(facts.coordinationRunId ? { coordinationRunId: facts.coordinationRunId } : {}) });
    const id = randomUUID();
    const startedAt = new Date(Date.now() - (facts.daysAgo ?? 1) * 86_400_000);
    const execution = { id, taskId: task.id, leaseId: id, provider, status: "running" as const, startedAt: startedAt.toISOString(), finishedAt: null, summary: null };
    store.createExecution(execution);
    store.setExecutionMetadata(id, id, "acp", model);
    store.updateExecution({ ...execution, status: facts.status ?? "completed", finishedAt: new Date(startedAt.getTime() + (facts.seconds ?? 60) * 1_000).toISOString(),
      usage: facts.tokens === undefined ? null : { total: facts.tokens } });
    if (facts.rating) service.rateExecution(id, facts.rating);
    return id;
  }
  const times = (count: number, provider: string, model: string, facts?: Parameters<typeof record>[2]) => Array.from({ length: count }, () => record(provider, model, facts));
  async function run(choice: object = {}, extra: { areaId?: string; kind?: TaskKind } = {}) {
    const task = service.createTask({ projectId: project.id, title: "Nova", prompt: "Implementar painel", kind: "implementation", ...extra });
    const response = await post(`/tasks/${task.id}/execute`, choice);
    expect(response.status, await response.clone().text()).toBe(202);
    await vi.waitFor(() => expect(executor.hasActiveRuns()).toBe(false));
    const { provider, request } = calls.at(-1)!;
    return { task, provider, model: request.model, routing: store.listDelegations(task.id)[0]!.routing };
  }
  return { databasePath, store, service, project, registry, calls, quotas, executor, get, post, record, times, run };
}

describe("escolha automática pelo histórico", () => {
  it("mantém a afinidade sem amostra e passa a usar o histórico, com registro auditável", async () => {
    const { store, times, run, get, project, calls, registry } = await fixture();
    times(2, "claude", "claude-model", { tokens: 100 });
    times(3, "codex", "codex-model", { tokens: 100 });
    const before = await run();
    expect(before).toMatchObject({ provider: "codex", model: undefined, routing: { mode: "fallback", selected: { provider: "codex", model: null } } });
    expect(before.routing!.reason).toContain("Amostra insuficiente");
    expect(registry.get("claude")!.adapter.catalog).not.toHaveBeenCalled();

    times(1, "claude", "claude-model", { tokens: 100, rating: "excellent" });
    times(1, "codex", "codex-model", { status: "failed" });
    times(3, "claude", "claude-antigo", { tokens: 1 });
    const chosen = await run({ provider: "auto" });
    expect(chosen).toMatchObject({ provider: "claude", model: "claude-model", routing: { version: 3, mode: "history", source: "default", selected: { provider: "claude", model: "claude-model" } } });
    const execution = store.listExecutions(chosen.task.id)[0]!;
    expect(chosen.routing!.executionId).toBe(execution.id);
    expect(store.listDelegations(chosen.task.id)[0]!.reason).toBe(chosen.routing!.reason);
    expect(chosen.routing!.participants.map(({ model, status, samples }) => [model, status, samples])).toEqual([
      ["claude-model", "compared", 3], ["codex-model", "compared", 4], ["claude-antigo", "ineligible", 3]]);

    const count = calls.length;
    const ranking = await get(`/routing/ranking?projectId=${project.id}&kind=implementation`);
    expect(ranking).toMatchObject({ mode: "history", selected: { provider: "claude", model: "claude-model" } });
    expect(calls).toHaveLength(count);
    const { items } = await get(`/routing/decisions?projectId=${project.id}&kind=implementation`);
    expect(items.map((item: any) => [item.record.mode, item.executionStatus])).toEqual([["history", "completed"], ["fallback", "completed"]]);
  });

  it("preserva a escolha explícita, o padrão por finalidade, o Automático desligado, a cota e a estratégia manual", async () => {
    const { store, times, run, quotas, project } = await fixture();
    times(3, "claude", "claude-model", { tokens: 10, rating: "excellent" });
    times(3, "codex", "codex-model", { tokens: 1_000, rating: "poor" });
    expect((await run()).provider).toBe("claude");

    const explicit = await run({ provider: "codex" });
    expect(explicit).toMatchObject({ provider: "codex", model: undefined, routing: undefined });
    store.savePurposeDefaults(project.id, { implementation: { provider: "codex", model: "codex-outro" } });
    expect(await run()).toMatchObject({ provider: "codex", model: "codex-outro", routing: undefined });
    expect((await run({ provider: "auto" })).provider).toBe("claude");
    store.savePurposeDefaults(project.id, {});

    quotas.claude = { usedPercent: 100, source: "account" };
    expect(await run()).toMatchObject({ provider: "codex", routing: { mode: "fallback" } });
    delete quotas.claude;
    store.saveProviderPreferences("claude", preferences({ automatic: false }), new Date().toISOString());
    expect(await run()).toMatchObject({ provider: "codex", routing: { mode: "fallback" } });
    store.saveProviderPreferences("claude", preferences(), new Date().toISOString());

    store.saveRoutingSettings(project.id, { ...defaultRoutingSettings, strategy: "manual" });
    expect(await run()).toMatchObject({ provider: "codex", routing: { mode: "manual", source: "project", participants: [] } });
  });

  it("suspende o Automático com explicação e mantém a escolha explícita quando a renovação não foi confirmada", async () => {
    const { store, service, registry, quotas, calls, get, post, project, run } = await fixture();
    const all = (signal: ProviderQuotaSignal) => { for (const { descriptor } of registry.list()) quotas[descriptor.id] = signal; };
    const resetAt = new Date(Date.now() + 3_600_000).toISOString();
    all({ usedPercent: 100, source: "account", resetAt, windows: [{ name: "conta", usedPercent: 100, resetAt, durationMinutes: 300 }] });
    const task = service.createTask({ projectId: project.id, title: "Nova", prompt: "Implementar painel", kind: "implementation" });
    const refused = await post(`/tasks/${task.id}/execute`, { provider: "auto" });
    expect(refused.ok).toBe(false);
    expect((await refused.json() as { error: string }).error).toMatch(/Automático suspenso.*cota esgotada.*nova leitura/);
    expect(store.getTask(task.id)).toMatchObject({ status: "queued" });
    expect(store.listExecutions(task.id)).toEqual([]);

    const ranking = `/routing/ranking?projectId=${project.id}&kind=implementation`;
    const preview = await get(ranking);
    expect(preview.estimate).toMatchObject({ suspended: expect.stringContaining("Automático suspenso"), recommended: null, alternative: null });
    expect(preview.estimate.quotas[0]).toMatchObject({ usedPercent: 100, resetAt, windows: [{ name: "conta" }], blocked: expect.stringContaining("cota esgotada") });

    all({ usedPercent: 100, source: "account", unconfirmed: true });
    expect((await get(ranking)).estimate).toMatchObject({ suspended: expect.stringContaining("ainda não foi confirmada"), recommended: null });
    expect(calls).toEqual([]);
    expect(await run({ provider: "codex" })).toMatchObject({ provider: "codex" });
  });

  it("estima antes de executar e desvia do orçamento reservado, sem enviar prompts", async () => {
    const { store, service, registry, executor, record, times, get, project, calls } = await fixture();
    const ranking = `/routing/ranking?projectId=${project.id}&kind=implementation`;
    times(2, "codex", "codex-model", { tokens: 600, daysAgo: 2 });
    expect((await get(ranking)).estimate).toMatchObject({ suspended: null, recommended: { provider: "codex", model: null, tokens: { range: null } } });

    for (const tokens of [100, 200, 300]) record("claude", "claude-model", { tokens, rating: "excellent", daysAgo: 2 });
    times(1, "codex", "codex-model", { tokens: 600, rating: "poor", daysAgo: 2 });
    const { mode, estimate } = await get(ranking);
    expect(mode).toBe("history");
    expect(estimate).toMatchObject({ suspended: null, alternative: { provider: "codex", model: "codex-model", tokens: { range: { typical: 600 } } },
      recommended: { provider: "claude", model: "claude-model", tokens: { samples: 3, needed: 3, range: { low: 120, typical: 200, high: 280, confidence: "low" } }, duration: { range: { typical: 60_000 } } } });
    expect(calls).toEqual([]);

    // One Codex run in progress should take the 500 tokens left, so even the affinity moves on.
    store.saveProviderPreferences("claude", preferences({ automatic: false }), new Date().toISOString());
    store.saveProviderPreferences("codex", preferences({ dailyTokenBudget: 500 }), new Date().toISOString());
    let finish!: () => void;
    const done = new Promise<void>((resolve) => { finish = resolve; });
    registry.get("codex")!.adapter.run = async () => { await done; return { provider: "codex", status: "success", response: "ok", durationMs: 1 }; };
    const task = service.createTask({ projectId: project.id, title: "Em andamento", prompt: "Implementar", kind: "implementation" });
    await executor.start(task.id, "codex");
    try {
      const reserved = await get(ranking);
      expect(reserved.selected.provider).not.toBe("codex");
      expect(reserved.reason).toContain("devem usar o que resta do orçamento");
      expect(reserved.estimate.quotas.find(({ provider }: { provider: string }) => provider === "codex").blocked).toContain("em andamento");
    } finally {
      finish();
      await vi.waitFor(() => expect(executor.hasActiveRuns()).toBe(false));
    }
  });

  it("não mistura finalidade, Área, período nem coordenação, e usa o modelo escolhido na Área", async () => {
    const { store, service, times, run, project } = await fixture();
    const areaId = new ProjectAreas(service).create(project.id, project.directories[0]!.id, "area", "Área").id;
    times(3, "claude", "claude-model", { areaId, tokens: 1_000 });
    times(3, "claude", "claude-outro", { areaId, tokens: 10 });
    times(3, "codex", "codex-model", { kind: "review" });
    times(3, "codex", "codex-model", { daysAgo: 91 });
    times(3, "codex", "codex-model", { coordinationRunId: randomUUID(), areaId });
    const since = new Date(Date.now() - 90 * 86_400_000).toISOString();
    expect(store.listRoutingEvidence({ projectId: project.id, areaId: null, kind: "implementation", since })).toEqual([]);
    expect(store.listRoutingEvidence({ projectId: project.id, areaId, kind: "implementation", since })).toHaveLength(6);
    expect(await run()).toMatchObject({ provider: "codex", routing: { mode: "fallback", participants: [] } });
    expect(await run({}, { areaId })).toMatchObject({ provider: "claude", model: "claude-outro", routing: { mode: "history" } });
  });

  it("guarda avaliações e configurações por escopo e valida as entradas", async () => {
    const { store, service, record, get, post, project } = await fixture();
    const id = record("claude", "claude-model");
    const rate = (rating: unknown, execution = id) => post(`/executions/${execution}/feedback`, { rating });
    expect(await (await rate("rework")).json()).toMatchObject({ feedback: { rating: "rework" } });
    expect(service.executionDetail(id)!.feedback).toMatchObject({ rating: "rework" });
    expect((await rate("ótima")).status).toBe(400);
    expect((await rate("good", "ausente")).status).toBe(404);
    expect(await (await rate(null)).json()).toEqual({ feedback: null });
    expect(service.executionDetail(id)!.feedback).toBeUndefined();
    await rate("good");
    expect(store.deleteTask(store.getExecution(id)!.taskId)).toBe(true);
    expect(store.getExecutionFeedback(id)).toBeNull();

    const scoped = `/routing/settings?projectId=${project.id}`;
    expect(await get(scoped)).toEqual({ global: null, project: null, effective: defaultRoutingSettings, source: "default" });
    const economy = { ...defaultRoutingSettings, strategy: "economy" };
    expect(await (await post("/routing/settings", { settings: economy })).json()).toMatchObject({ source: "global" });
    expect(await get(scoped)).toMatchObject({ source: "global", effective: economy });
    expect(await (await post(scoped, { settings: { ...economy, strategy: "speed" } })).json()).toMatchObject({ source: "project", global: economy, effective: { strategy: "speed" } });
    expect(await (await post(scoped, { settings: null })).json()).toMatchObject({ source: "global", project: null });
    expect((await post(scoped, { settings: { strategy: "speed" } })).status).toBe(400);
    expect(await get("/routing/ranking?kind=implementation")).toHaveProperty("error");
    expect(await get("/routing/decisions?limit=0")).toHaveProperty("error");
    expect(await get("/routing/settings?projectId=ausente")).toEqual({ error: "Projeto não encontrado." });
  });

  it("lê custo e retrabalho do que foi registrado, sem inventar o que falta", async () => {
    const { store, record, project } = await fixture();
    const since = new Date(Date.now() - 90 * 86_400_000).toISOString();
    const evidence = () => store.listRoutingEvidence({ projectId: project.id, areaId: null, kind: "implementation", since });
    const id = record("claude", "claude-model", { tokens: 100 });
    store.saveConsumptionPrice({ provider: "claude", model: "claude-model", channel: "agent", billing: "api", currency: "USD", effectiveFrom: since,
      rates: { input: 1, output: 2, cacheRead: null, cacheWrite: null } });
    // Only the total was reported, so there is a price but no cost.
    expect(evidence()).toMatchObject([{ executionId: id, tokens: 100, cost: null, repeated: false }]);

    const execution = store.getExecution(id)!;
    store.updateExecution({ ...execution, usage: { total: 3_000_000, input: 1_000_000, output: 2_000_000 } });
    expect(evidence()).toMatchObject([{ tokens: 3_000_000, cost: { amount: 5, currency: "USD", billing: "api" } }]);

    const again = randomUUID();
    const next = { id: again, taskId: execution.taskId, leaseId: again, provider: "claude", status: "running" as const, startedAt: new Date().toISOString(), finishedAt: null, summary: null };
    store.createExecution(next);
    expect(evidence()).toMatchObject([{ executionId: id, repeated: true }]);
  });

  it("aplica a configuração da finalidade antes da geral e lê a antiga sem novos critérios", async () => {
    const { store, databasePath, get, post, project, run } = await fixture();
    const table = () => { const db = new Database(databasePath, { readonly: true }); try { return db.prepare("SELECT 1 FROM sqlite_master WHERE name = 'routing_purpose_settings'").get() !== undefined; } finally { db.close(); } };
    const path = (kind: string, projectId?: string) => `/routing/settings?kind=${kind}${projectId ? `&projectId=${projectId}` : ""}`;
    // As version 1 wrote it.
    store.saveRoutingSettings(null, legacySettings as unknown as RoutingSettings);
    expect(await get(path("implementation", project.id))).toMatchObject({ source: "global", effective: { weights: { ...noWeights, ...legacySettings.weights } }, purpose: { global: null, project: null } });
    expect(table()).toBe(false);

    const strategy = (value: RoutingStrategy) => ({ settings: { ...defaultRoutingSettings, strategy: value } });
    expect(await (await post(path("implementation"), strategy("speed"))).json()).toMatchObject({ source: "global_kind", effective: { strategy: "speed" } });
    expect(await get(path("review", project.id))).toMatchObject({ source: "global", effective: { strategy: "balanced" } });
    await post(`/routing/settings?projectId=${project.id}`, strategy("economy"));
    expect(await get(path("implementation", project.id))).toMatchObject({ source: "project", effective: { strategy: "economy" } });
    await post(path("implementation", project.id), strategy("manual"));
    expect(await run()).toMatchObject({ routing: { mode: "manual", source: "project_kind" } });
    expect(await (await post(path("implementation", project.id), { settings: null })).json()).toMatchObject({ source: "project", purpose: { project: null, global: { strategy: "speed" } } });
    expect((await post(path("unknown"), strategy("speed"))).status).toBe(400);
  });

  describe("troca automática antes do envio", () => {
    const refusal = (provider: string) => ({ provider, status: "error" as const, response: "", durationMs: 1, error: "Falta autenticação.", notStarted: true as const });
    /** Only Codex, first by affinity, and Claude take part. */
    async function pair() {
      const f = await fixture();
      for (const { descriptor } of f.registry.list()) {
        if (descriptor.id !== "codex" && descriptor.id !== "claude") f.store.saveProviderPreferences(descriptor.id, preferences({ automatic: false }), new Date().toISOString());
      }
      const task = () => f.service.createTask({ projectId: f.project.id, title: "Nova", prompt: "Implementar painel", kind: "implementation" });
      const settled = () => vi.waitFor(() => expect(f.executor.hasActiveRuns()).toBe(false));
      return { ...f, task, settled, adapter: (id: string) => f.registry.get(id)!.adapter };
    }

    it("passa a mesma execução ao próximo provedor, uma vez, com o mesmo pedido e o rastro gravado", async () => {
      const { store, executor, adapter, task, settled, calls, get, project } = await pair();
      const refused: AgentRunRequest[] = [];
      adapter("codex").run = async (request) => { refused.push(request); return refusal("codex"); };
      const { id } = task();
      const answer = adapter("claude").run;
      let again: unknown = "não tentado";
      adapter("claude").run = async (request) => {
        const active = store.listExecutions(id)[0]!;
        // Nobody goes back to a provider of the chain, not even with the right lease.
        again = store.reassignExecution(active.id, active.leaseId!, { at: "", stage: "start", from: { provider: "claude", model: null }, to: { provider: "codex", model: null }, reason: "", choice: "", skipped: [] }, "acp");
        return answer(request);
      };
      await executor.start(id, "auto");
      await settled();

      expect(refused).toHaveLength(1);
      expect(calls.map(({ provider }) => provider)).toEqual(["claude"]);
      expect(calls[0]!.request).toMatchObject({ prompt: refused[0]!.prompt, cwd: refused[0]!.cwd, editPolicy: refused[0]!.editPolicy });
      expect(again).toBeNull();
      const executions = store.listExecutions(id);
      expect(executions).toHaveLength(1);
      expect(executions[0]).toMatchObject({ provider: "claude", status: "completed" });
      expect(store.consumption.get(`execution:${executions[0]!.id}`)).toMatchObject({ provider: "claude" });
      expect(store.listExecutionEvents(executions[0]!.id).filter(({ kind }) => kind === "provider_fallback")).toHaveLength(1);
      const { items } = await get(`/routing/decisions?projectId=${project.id}`);
      expect(items).toHaveLength(1);
      expect(items[0].record).toMatchObject({ selected: { provider: "codex" },
        fallbacks: [{ stage: "start", from: { provider: "codex" }, to: { provider: "claude" }, reason: "Falta autenticação.", choice: expect.stringContaining("Claude") }] });
      expect(items[0].record.candidates.find(({ provider }: { provider: string }) => provider === "claude")).toMatchObject({ blocked: null, reserved: 0 });
    });

    it.each([
      ["erro sem prova", async () => ({ ...refusal("codex"), notStarted: undefined })],
      ["resposta parcial", async () => ({ ...refusal("codex"), response: "Comecei" })],
      ["consumo informado", async () => ({ ...refusal("codex"), usage: { total: 1 } })],
      ["exceção desconhecida", async () => { throw new Error("conexão perdida"); }]
    ])("não repete em estado incerto ou parcial: %s", async (_name, run) => {
      const { store, executor, adapter, task, settled, calls } = await pair();
      adapter("codex").run = run as unknown as AgentAdapter["run"];
      const { id } = task();
      await executor.start(id, "auto");
      await settled();
      expect(calls).toEqual([]);
      expect(store.listExecutions(id)).toMatchObject([{ provider: "codex", status: "failed" }]);
      expect(store.listDelegations(id)[0]!.routing).not.toHaveProperty("fallbacks");
    });

    it("não troca uma escolha explícita nem um padrão por finalidade", async () => {
      const { store, executor, adapter, task, settled, calls, project } = await pair();
      adapter("codex").run = async () => refusal("codex");
      const explicit = task();
      await executor.start(explicit.id, "codex");
      await settled();
      store.savePurposeDefaults(project.id, { implementation: { provider: "codex", model: "codex-outro" } });
      const pinned = task();
      await executor.start(pinned.id);
      await settled();
      expect(calls).toEqual([]);
      for (const { id } of [explicit, pinned]) expect(store.listExecutions(id)).toMatchObject([{ provider: "codex", status: "failed" }]);
    });

    it("tenta cada provedor uma vez e encerra com os motivos quando ninguém assume", async () => {
      const { store, executor, adapter, task, settled } = await pair();
      const codex = vi.fn(async () => refusal("codex"));
      const claude = vi.fn(async () => refusal("claude"));
      adapter("codex").run = codex;
      adapter("claude").run = claude;
      const { id } = task();
      await executor.start(id, "auto");
      await settled();
      expect([codex.mock.calls.length, claude.mock.calls.length]).toEqual([1, 1]);
      expect(store.listExecutions(id)).toMatchObject([{ provider: "claude", status: "failed", summary: expect.stringContaining("Nenhuma alternativa assumiu") }]);
      expect(store.listDelegations(id)[0]!.routing!.fallbacks).toMatchObject([{ to: { provider: "claude" } }, { from: { provider: "claude" }, to: null }]);
    });

    it("respeita a cota e as vagas das alternativas ao trocar", async () => {
      const { store, executor, adapter, task, settled, quotas, calls } = await pair();
      adapter("codex").run = async () => { quotas.claude = { usedPercent: 100, source: "account" }; return refusal("codex"); };
      const { id } = task();
      await executor.start(id, "auto");
      await settled();
      expect(calls).toEqual([]);
      expect(store.listDelegations(id)[0]!.routing!.fallbacks).toMatchObject([{ to: null, skipped: [{ provider: "claude", reason: expect.stringContaining("cota esgotada") }] }]);
    });

    it("troca de provedor na fila quando a cota acaba, sem perder a reserva", async () => {
      const { store, executor, adapter, task, settled, quotas, calls } = await pair();
      executor.setExecutionLimits(1, {});
      const answer = adapter("claude").run;
      let release!: () => void;
      const gate = new Promise<void>((resolve) => { release = resolve; });
      adapter("claude").run = async (request) => { await gate; return answer(request); };
      await executor.start(task().id, "claude");
      const { id } = task();
      try {
        expect(await executor.start(id, "auto")).toMatchObject({ waitingForSlot: true });
        expect(store.listExecutions(id)[0]).toMatchObject({ provider: "codex", status: "planned" });
        quotas.codex = { usedPercent: 100, source: "account" };
      } finally { release(); }
      const { leaseId } = store.listExecutions(id)[0]!;
      await settled();
      expect(calls.map(({ provider }) => provider)).toEqual(["claude", "claude"]);
      expect(store.listExecutions(id)).toMatchObject([{ provider: "claude", status: "completed", leaseId }]);
      expect(store.listDelegations(id)[0]!.routing!.fallbacks).toMatchObject([{ stage: "queue", from: { provider: "codex" }, to: { provider: "claude" }, reason: expect.stringContaining("cota esgotada") }]);
    });

    /** The quota ends between the choice of the router and the last check before the reservation. */
    const spendAfterChoice = (store: SqliteControlRoomStore, quotas: Record<string, ProviderQuotaSignal>, ...providers: string[]) =>
      vi.spyOn(store, "listRoutingEvidence").mockImplementationOnce(() => {
        for (const provider of providers) quotas[provider] = { usedPercent: 100, source: "account" };
        return [];
      });

    it("troca antes de reservar e, com dois pedidos simultâneos, cria uma única execução", async () => {
      const { store, executor, task, settled, quotas, calls } = await pair();
      const { id } = task();
      spendAfterChoice(store, quotas, "codex");
      const starts = await Promise.allSettled([executor.start(id, "auto"), executor.start(id, "auto")]);
      await settled();
      expect(starts.filter(({ status }) => status === "fulfilled")).toHaveLength(1);
      expect(calls.map(({ provider }) => provider)).toEqual(["claude"]);
      expect(store.listExecutions(id)).toMatchObject([{ provider: "claude", status: "completed" }]);
    });

    it("grava o rastro da troca feita antes de reservar", async () => {
      const { store, executor, task, settled, quotas, calls } = await pair();
      const { id } = task();
      spendAfterChoice(store, quotas, "codex");
      await executor.start(id, "auto");
      await settled();
      expect(calls.map(({ provider }) => provider)).toEqual(["claude"]);
      expect(store.listExecutions(id)).toMatchObject([{ provider: "claude", status: "completed" }]);
      expect(store.listDelegations(id)).toHaveLength(1);
      expect(store.listDelegations(id)[0]!.routing).toMatchObject({ selected: { provider: "claude" },
        fallbacks: [{ stage: "selection", from: { provider: "codex" }, to: { provider: "claude" }, reason: expect.stringContaining("cota esgotada") }] });
    });

    it("sem alternativa antes de reservar, mantém a tarefa na fila e não envia nada", async () => {
      const { store, executor, task, quotas, calls } = await pair();
      const { id } = task();
      spendAfterChoice(store, quotas, "codex", "claude");
      await expect(executor.start(id, "auto")).rejects.toThrow(/cota esgotada/);
      expect(calls).toEqual([]);
      expect(store.getTask(id)).toMatchObject({ status: "queued" });
      expect(store.listExecutions(id)).toEqual([]);
    });

    it("não troca depois de um cancelamento", async () => {
      const { store, executor, adapter, task, settled, calls } = await pair();
      const { id } = task();
      adapter("codex").run = async () => { executor.cancel(store.listExecutions(id)[0]!.id); return refusal("codex"); };
      await executor.start(id, "auto");
      await settled();
      expect(calls).toEqual([]);
      expect(store.listExecutions(id)).toMatchObject([{ provider: "codex", status: "cancelled" }]);
    });
  });

  describe("simulador", () => {
    const suppose = (provider: string, extra: Partial<RoutingAssumption> = {}): RoutingAssumption => ({ provider, unavailable: false, quota: null, reserved: null, ...extra });
    const input = (extra: Partial<RoutingSimulationInput> = {}): RoutingSimulationInput => ({ prompt: "", settings: null, providers: [], ...extra });
    /** Claude is better rated and Codex spends less. */
    async function simulator() {
      const f = await fixture();
      f.times(3, "claude", "claude-model", { tokens: 200, rating: "excellent", daysAgo: 2 });
      f.times(3, "codex", "codex-model", { tokens: 100, rating: "poor", daysAgo: 2 });
      const scope = { projectId: f.project.id, areaId: null, kind: "implementation" as const };
      const now = new Date();
      return { ...f, now, path: `/routing/simulation?projectId=${f.project.id}&kind=implementation`,
        simulate: (extra?: Partial<RoutingSimulationInput>) => f.executor.simulateRouting(scope, input(extra), now) };
    }

    it("compara com a situação atual sem gravar, enviar nem consultar provedores, sempre com o mesmo resultado", async () => {
      const { databasePath, registry, calls, post, path, simulate, get, project } = await simulator();
      const probes = registry.list().flatMap(({ adapter }) => [vi.spyOn(adapter, "health"), vi.spyOn(adapter, "verify"), vi.spyOn(adapter, "catalog")]);
      const db = new Database(databasePath, { readonly: true });
      try {
        const version = () => db.pragma("data_version", { simple: true });
        const before = version();
        const providers = [suppose("claude", { unavailable: true }), suppose("codex", { reserved: 1 })];
        const first = await simulate({ providers });
        expect(await simulate({ providers: [...providers].reverse() })).toEqual(first);
        expect(first.baseline.selected).toEqual({ provider: "claude", model: "claude-model" });
        expect(first.simulated.selected).toMatchObject({ provider: "codex" });
        expect(first.simulated.candidates!.find(({ provider }) => provider === "claude")!.blocked).toContain("indisponível nesta simulação");
        expect(first.comparison.find(({ provider }) => provider === "claude")).toMatchObject({ before: { position: 1, status: "compared" }, after: { position: null, status: "ineligible" } });

        const response = await post(path, input({ prompt: "Revisar o código", providers }));
        expect(response.status, await response.clone().text()).toBe(200);
        expect(await response.json()).toMatchObject({ kind: "review", simulated: { participants: [] } });
        expect(version()).toBe(before);
      } finally { db.close(); }
      for (const probe of probes) expect(probe).not.toHaveBeenCalled();
      expect(calls).toEqual([]);

      const real = await get(`/routing/ranking?projectId=${project.id}&kind=implementation`);
      const order = (record: RoutingRecord) => record.participants.map(({ provider, model }) => [provider, model]);
      expect(order(real)).toEqual(order((await simulate()).baseline));
    });

    it("muda os pesos só na simulação e explica a diferença por critério", async () => {
      const { store, project, simulate } = await simulator();
      const { baseline, simulated, comparison } = await simulate({ settings: only({ usage: 1 }) });
      expect(baseline).toMatchObject({ source: "default", selected: { provider: "claude" } });
      expect(simulated).toMatchObject({ source: "simulated", selected: { provider: "codex", model: "codex-model" } });
      expect(comparison[0]).toMatchObject({ provider: "codex", before: { position: 2 }, after: { position: 1, score: 100 } });
      expect(comparison[0]!.changes[0]).toMatchObject({ criterion: "usage", points: expect.any(Number) });
      expect(store.getRoutingSettings(project.id)).toBeNull();
      expect(store.getRoutingSettings(null)).toBeNull();
    });

    it("simula o esgotamento de um e de todos os provedores", async () => {
      const { registry, simulate } = await simulator();
      const spent = { quota: { usedPercent: 100, resetMinutes: 1 } };
      const one = await simulate({ providers: [suppose("claude", spent)] });
      // The renewal is near, but no reading confirmed it.
      expect(one.simulated.selected).toMatchObject({ provider: "codex" });
      expect(one.simulated.estimate.quotas.find(({ provider }) => provider === "claude")).toMatchObject({ usedPercent: 100, blocked: expect.stringContaining("cota esgotada") });
      const all = await simulate({ providers: registry.ids().map((id) => suppose(id, spent)) });
      expect(all.simulated).toMatchObject({ selected: null, estimate: { suspended: expect.stringContaining("Automático suspenso"), recommended: null } });
      expect(all.baseline.selected).toMatchObject({ provider: "claude" });
    });

    it("considera o tempo até a renovação e as reservas contra o orçamento", async () => {
      const { store, simulate } = await simulator();
      const quota = (resetMinutes: number) => ({ quota: { usedPercent: 70, resetMinutes } });
      const { simulated } = await simulate({ settings: only({ reset: 1 }), providers: [suppose("claude", quota(7 * 24 * 60)), suppose("codex", quota(60))] });
      expect(simulated.participants.map(({ provider, indicators }) => [provider, indicators.reset.value, indicators.reset.score])).toEqual([["codex", 3_600_000, 99.58], ["claude", 604_800_000, 30]]);

      store.saveProviderPreferences("claude", preferences({ dailyTokenBudget: 390 }), new Date().toISOString());
      expect((await simulate({ providers: [suppose("claude", { reserved: 1 })] })).simulated.participants.find(({ provider }) => provider === "claude")).toMatchObject({ status: "compared" });
      const held = await simulate({ providers: [suppose("claude", { reserved: 2 })] });
      expect(held.simulated.selected).toMatchObject({ provider: "codex" });
      expect(held.comparison.find(({ provider }) => provider === "claude")!.after).toMatchObject({ status: "ineligible", note: expect.stringContaining("o que resta do orçamento") });
    });

    it("não deixa a hipótese liberar um orçamento local", () => {
      const at = new Date("2026-12-30T12:00:00.000Z");
      const low = { usedPercent: 10, resetMinutes: 60 };
      expect(assumedQuota({ usedPercent: 95, source: "budget" }, low, at)).toEqual({ usedPercent: 95, source: "budget" });
      expect(assumedQuota({ usedPercent: 5, source: "account", blocked: true }, low, at)).toMatchObject({ blocked: true });
      expect(assumedQuota({ usedPercent: 95, source: "account" }, low, at)).toEqual({ usedPercent: 10, source: "account", resetAt: "2026-12-30T13:00:00.000Z" });
    });

    it("recusa provedores duplicados ou desconhecidos e valores fora dos limites", async () => {
      const { path, post, get } = await simulator();
      const invalid = [
        input({ providers: [suppose("claude"), suppose("claude", { unavailable: true })] }), input({ providers: [suppose("ausente")] }),
        input({ providers: [suppose("claude", { quota: { usedPercent: 101, resetMinutes: null } })] }), input({ providers: [suppose("claude", { quota: { usedPercent: 1, resetMinutes: 0 } })] }),
        input({ providers: [suppose("claude", { reserved: -1 })] }), input({ settings: { ...defaultRoutingSettings, minSamples: 0 } }), { ...input(), save: true }, {}
      ];
      for (const body of invalid) expect((await post(path, body)).status).toBe(400);
      expect(await get(path)).toHaveProperty("error");
    });
  });

  it("abre um banco anterior sem perder nem reinterpretar as decisões", async () => {
    const { databasePath, run, project } = await fixture();
    const { task } = await run();
    const copy = `${databasePath}.antigo`;
    const db = new Database(databasePath);
    await db.backup(copy);
    db.close();
    const legacy = new Database(copy);
    downgradeToUnversioned(legacy);
    legacy.exec("ALTER TABLE delegation_decisions DROP COLUMN routing_json; DROP TABLE routing_settings; DROP TABLE execution_feedback");
    legacy.close();
    const reopened = new SqliteControlRoomStore(copy);
    try {
      expect(reopened.listDelegations(task.id)).toHaveLength(1);
      expect(reopened.listDelegations(task.id)[0]).not.toHaveProperty("routing");
      expect(reopened.listRoutingDecisions({ projectId: project.id, limit: 20 })).toEqual([]);
      expect(reopened.getRoutingSettings(null)).toBeNull();
    } finally { reopened.close(); }
  });
});
