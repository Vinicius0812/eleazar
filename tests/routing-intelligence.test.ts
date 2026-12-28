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
import type { AgentRunRequest, ProviderQuotaSignal, TaskKind } from "../src/core/contracts.js";
import { Orchestrator } from "../src/core/orchestrator.js";
import { parseRoutingSettings, rankRouting, type RoutingEntry } from "../src/core/routing-intelligence.js";
import { defaultRoutingSettings, type FeedbackRating, type RoutingEvidence, type RoutingStrategy } from "../src/core/routing-intelligence-types.js";
import { SqliteControlRoomStore } from "../src/persistence/sqlite-control-room-store.js";
import { acpRegistry, downgradeToUnversioned, preferences } from "./helpers.js";

const entry = (model: string, facts: Partial<RoutingEvidence>, extra: Partial<RoutingEntry> = {}): RoutingEntry => ({
  provider: "claude", model, affinity: 50, exclusion: null,
  evidence: [1, 2, 3].map((index) => ({ executionId: `${model}${index}`, provider: "claude", model, status: "completed", durationMs: 1_000, tokens: 100, rating: null, ...facts })),
  capacity: { quotaPercent: null, dailyTokenBudget: null, todayTokens: 0, reserved: 0, limit: 2 }, ...extra
});

describe("nota do histórico", () => {
  it("compara os participantes, tira o critério sem dados e trata ausência parcial como neutra", () => {
    const { weights, participants } = rankRouting(defaultRoutingSettings, [entry("b", { tokens: 200 }), entry("a", {})]);
    expect(weights).toEqual({ success: 40, quality: 0, usage: 26.67, duration: 20, availability: 13.33 });
    expect(participants.map(({ model, score }) => [model, score])).toEqual([["a", 92], ["b", 78.73]]);
    expect(participants[0]!.indicators.quality).toEqual({ value: null, samples: 0, score: 50 });

    const partial = rankRouting(defaultRoutingSettings, [entry("a", { tokens: null }), entry("b", {})]).participants;
    expect(partial.find(({ model }) => model === "a")!.indicators.usage).toEqual({ value: null, samples: 0, score: 50 });
  });

  it("aplica as estratégias e desempata sempre na mesma ordem", () => {
    const entries = [entry("a", { rating: "poor", durationMs: 10_000 }), entry("b", { rating: "excellent", tokens: 1_000 })];
    const winner = (strategy: RoutingStrategy) => rankRouting({ ...defaultRoutingSettings, strategy }, entries).participants[0]!.model;
    expect((["balanced", "economy", "performance", "speed"] as const).map(winner)).toEqual(["b", "a", "b", "b"]);

    const tied = [entry("z", {}), entry("c", {}, { affinity: 40 }), entry("d", {})];
    for (const order of [tied, [...tied].reverse()]) expect(rankRouting(defaultRoutingSettings, order).participants.map(({ model }) => model)).toEqual(["d", "z", "c"]);
  });

  it("projeta o orçamento com as reservas e penaliza a cota perto do limite", () => {
    const [free, busy] = rankRouting(defaultRoutingSettings, [
      entry("a", {}, { capacity: { quotaPercent: 70, dailyTokenBudget: 1_000, todayTokens: 700, reserved: 1, limit: 2 } }), entry("b", {})]).participants;
    expect(free!.model).toBe("b");
    expect(busy).toMatchObject({ quotaPercent: 90, note: "Cota prevista em 90%: -40 pontos.", indicators: { availability: { score: 10 } } });
  });

  it("recusa configurações incompletas ou fora dos limites", () => {
    expect(parseRoutingSettings(defaultRoutingSettings)).toEqual(defaultRoutingSettings);
    const zero = { success: 0, quality: 0, usage: 0, duration: 0, availability: 0 };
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
    expect(chosen).toMatchObject({ provider: "claude", model: "claude-model", routing: { version: 1, mode: "history", source: "default", selected: { provider: "claude", model: "claude-model" } } });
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
