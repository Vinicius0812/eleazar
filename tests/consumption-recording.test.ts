import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";

import Database from "better-sqlite3";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { cliConsumption } from "../src/cli-consumption.js";
import { AutomationService } from "../src/control-room/automations.js";
import { CommitSuggestionService } from "../src/control-room/commit-suggestion.js";
import { createCoordinationService } from "../src/control-room/coordinations.js";
import { createLocalControlRoomService } from "../src/control-room/local-service.js";
import { ControlRoomTaskExecutor } from "../src/control-room/task-executor.js";
import { consumptionId, consumptionTotals, startedCallConsumption, type ConsumptionRecord } from "../src/core/consumption.js";
import { runAdapterRecorded, runRecorded } from "../src/core/consumption-recorder.js";
import type { AgentAdapter, AgentRunRequest, AgentRunResult, ProviderCatalog } from "../src/core/contracts.js";
import type { RepositoryPublisher, TaskExecution } from "../src/core/control-room.js";
import { ConversationService } from "../src/core/conversation-service.js";
import type { Coordination, CoordinationParticipant, CoordinationRun, CoordinationSubtask } from "../src/core/coordination.js";
import { newReview } from "../src/core/coordination-review.js";
import type { GroupAcp, GroupChatResponder } from "../src/core/group-chat.js";
import { Orchestrator } from "../src/core/orchestrator.js";
import { usageHistory } from "../src/core/usage-history.js";
import { SqliteConsumptionStore } from "../src/persistence/sqlite-consumption-store.js";
import { SqliteControlRoomStore } from "../src/persistence/sqlite-control-room-store.js";
import { acpRegistry, preferences, registryOf } from "./helpers.js";

const at = "2026-12-29T10:00:00.000Z";
const later = "2026-12-29T10:05:00.000Z";
const unknown = { total: null, input: null, output: null, thinking: null, cacheRead: null, cacheWrite: null };
const alpha: CoordinationParticipant = { provider: "claude", model: "a" };
const beta: CoordinationParticipant = { provider: "claude", model: "b" };

let temp: string;
let path: string;
let db: SqliteControlRoomStore;
let service: ReturnType<typeof createLocalControlRoomService>;
let project: ReturnType<typeof service.registerProject>;
const cleanup: Array<() => Promise<void>> = [];

beforeEach(async () => {
  temp = await mkdtemp(join(await realpath(tmpdir()), "eleazar-consumo-"));
  path = join(temp, "control-room.sqlite");
  db = new SqliteControlRoomStore(path);
  service = createLocalControlRoomService(db);
  await mkdir(join(temp, "projeto"));
  project = service.registerProject({ name: "Projeto", path: join(temp, "projeto"), isolation: "direct" });
});
afterEach(async () => {
  for (const close of cleanup.splice(0)) await close();
  db.close();
  await rm(temp, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

function reopen(): void {
  db.close();
  db = new SqliteControlRoomStore(path);
  service = createLocalControlRoomService(db);
}
function raw<T>(work: (connection: Database.Database) => T, file = path): T {
  const connection = new Database(file);
  try { return work(connection); } finally { connection.close(); }
}
const newTask = (extra: { coordinationRunId?: string } = {}) =>
  service.createTask({ projectId: project.id, title: "TITULO_PRIVADO", prompt: "PROMPT_PRIVADO", kind: "research", ...extra }).id;
const attempt = (id: string, taskId: string, extra: Partial<TaskExecution> = {}): TaskExecution =>
  ({ id, taskId, leaseId: id, provider: "codex", status: "running", startedAt: at, finishedAt: null, summary: null, ...extra });
const finished = (id: string, taskId: string, extra: Partial<TaskExecution> = {}) =>
  attempt(id, taskId, { status: "completed", finishedAt: later, summary: "RESUMO_PRIVADO", output: "SAIDA_PRIVADA", ...extra });
const newConversation = (projectId: string | null = project.id) => {
  const id = randomUUID();
  db.createConversation({ id, title: "Conversa", space: "code", projectId, createdAt: at, updatedAt: at });
  return id;
};
const aborted = (signal: AbortSignal) => new Promise<void>((resolve) => {
  if (signal.aborted) resolve(); else signal.addEventListener("abort", () => resolve(), { once: true });
});

/** Real service, router and executor over adapters that never start a process. */
function host(run: (request: AgentRunRequest) => Promise<Omit<AgentRunResult, "provider">>) {
  const registry = acpRegistry({}, (id) => db.getProviderPreferences(id) ?? preferences());
  const spy = vi.fn(run);
  for (const { adapter } of registry.list()) {
    adapter.run = async (request) => ({ provider: adapter.provider, ...await spy(request) });
    adapter.catalog = async (): Promise<ProviderCatalog> => ({ runtime: { path: "fake", version: "1", source: "test" }, protocolVersion: 1, settings: [],
      defaultModel: "base", models: [{ id: "base", name: "Base" }], capabilities: { loadSession: true } });
  }
  const executor = new ControlRoomTaskExecutor(service, new Orchestrator(registry), registry);
  cleanup.push(() => executor.closeAll("fim do teste"));
  return { executor, run: spy, idle: () => vi.waitFor(() => expect(executor.hasActiveRuns()).toBe(false), { timeout: 5_000 }) };
}
const answer = (usage?: AgentRunResult["usage"]): Omit<AgentRunResult, "provider"> => ({ status: "success", response: "SAIDA_PRIVADA", durationMs: 1, ...(usage ? { usage } : {}) });

describe("tarefas e automações", () => {
  it("grava cada tentativa junto com o resultado e distingue parcial, zero e desconhecido", async () => {
    const answers = [answer({ input: 10, output: 5, cacheWrite: 4, total: 19 }), answer(), answer({ total: 0 }), { ...answer({ input: 3 }), status: "error" as const, error: "ERRO_PRIVADO" }];
    const { executor, idle } = host(async () => answers.shift()!);
    const taskId = newTask();
    await executor.start(taskId, "codex");
    await idle();
    for (let turn = 0; turn < 3; turn += 1) { await executor.continueTask(taskId, "MENSAGEM_PRIVADA"); await idle(); }

    const [failed, zero, missing, full] = db.listExecutions(taskId).map(({ id }) => db.consumption.get(consumptionId("execution", id)));
    expect(db.consumption.list()).toHaveLength(4);
    expect(full).toMatchObject({ origin: "task", source: "primary", channel: "agent", provider: "codex", projectId: project.id, links: { taskId }, state: "completed", coverage: "reported",
      tokens: { ...unknown, input: 10, output: 5, cacheWrite: 4, total: 19 } });
    expect(missing).toMatchObject({ state: "completed", coverage: "unavailable", tokens: unknown });
    expect(zero).toMatchObject({ coverage: "reported", tokens: { ...unknown, total: 0 } });
    expect(failed).toMatchObject({ state: "failed", coverage: "reported", tokens: { ...unknown, input: 3 } });
    // What existed is still written, and the old readings do not change.
    expect(db.listExecutions(taskId).at(-1)!.usage).toEqual({ input: 10, output: 5, cacheWrite: 4, total: 19 });
    expect(db.tokensFinishedSince("2000-01-01T00:00:00.000Z").get("codex")).toBe(19);
    expect(usageHistory(db, { period: "all" }).totals.tokens.map(({ field }) => field)).not.toContain("cacheWrite");
    expect(JSON.stringify(raw((connection) => connection.prepare("SELECT * FROM consumption_records").all()))).not.toMatch(/PRIVAD/);
  });

  it("guarda o uso que chega depois do cancelamento, mesmo com a tarefa já apagada", async () => {
    let release = () => {};
    const { executor, run, idle } = host(async ({ signal }) => {
      await aborted(signal!);
      await new Promise<void>((resolve) => { release = resolve; });
      return { status: "error", response: "", durationMs: 1, error: "cancelada", usage: { total: 7 } };
    });
    for (const removed of [false, true]) {
      const taskId = newTask();
      const calls = run.mock.calls.length;
      await executor.start(taskId, "codex");
      await vi.waitFor(() => expect(run.mock.calls.length).toBe(calls + 1), { timeout: 5_000 });
      const { id } = db.listExecutions(taskId)[0]!;
      release = () => {};
      executor.cancel(id);
      expect(db.consumption.get(consumptionId("execution", id))).toMatchObject({ state: "cancelled", coverage: "unavailable" });
      await delay(20);
      if (removed) expect(db.deleteTask(taskId)).toBe(true);
      release();
      await idle();
      expect(db.consumption.get(consumptionId("execution", id))).toMatchObject({ state: "cancelled", coverage: "reported", tokens: { total: 7 } });
      // The closed execution keeps refusing the late result.
      expect(db.getExecution(id)?.usage ?? null).toBeNull();
    }
  });

  it("marca a interrupção em um reinício e aceita um único uso tardio", () => {
    db.createExecution(attempt("e1", newTask()));
    const id = consumptionId("execution", "e1");
    expect(db.consumption.get(id)).toMatchObject({ state: "running", coverage: "pending" });
    reopen();
    db.recoverInterruptedExecutions("reinício");
    db.recoverInterruptedExecutions("reinício");
    expect(db.consumption.list()).toMatchObject([{ id, state: "interrupted", coverage: "unavailable", durationMs: null }]);
    expect(db.addConsumptionUsage(id, {})).toBe(false);
    expect(db.addConsumptionUsage(id, { input: 0 })).toBe(true);
    expect(db.addConsumptionUsage(id, { input: 9 })).toBe(false);
    expect(db.addConsumptionUsage("execution:outra", { input: 9 })).toBe(false);
    expect(db.consumption.get(id)!.tokens).toEqual({ ...unknown, input: 0 });
  });

  it("a cópia da automação completa a execução sem contar duas vezes", async () => {
    const { executor, idle } = host(async () => answer({ total: 15 }));
    const automations = new AutomationService({ store: db.automations, service, executor, now: () => new Date(at), blocked: () => false,
      quota: async () => ({ windows: [{ name: "conta", usedPercent: 10, resetAt: null, durationMinutes: 300 }], budgetUsedPercent: null }) });
    cleanup.unshift(() => automations.close());
    automations.start(0);
    const { id } = automations.create({ name: "Diária", projectId: project.id, directoryId: project.directories[0]!.id, prompt: "PROMPT_PRIVADO", provider: "codex",
      schedule: { type: "daily", time: "11:00", timeZone: "UTC" } });
    automations.runNow(id);
    automations.tick();
    await vi.waitFor(() => expect(automations.hasActive() || executor.hasActiveRuns()).toBe(false), { timeout: 5_000 });
    await idle();
    automations.tick();
    const [run] = automations.runs(id);
    expect(run).toMatchObject({ status: "completed", usage: { total: 15 } });
    const recorded = db.consumption.list();
    expect(recorded).toMatchObject([{ id: consumptionId("execution", run!.executionId!), origin: "automation", source: "primary", tokens: { total: 15 },
      links: { automationId: id, automationRunId: run!.id, taskId: run!.taskId } }]);
    expect(db.consumption.list({ automationId: id })).toEqual(recorded);
    expect(db.deleteTask(run!.taskId!)).toBe(true);
    expect(db.consumption.list()).toEqual(recorded);
  });
});

describe("banco", () => {
  it("desfaz o resultado quando o registro falha, e o registro quando o resultado falha", () => {
    const taskId = newTask();
    db.createExecution(attempt("e1", taskId));
    const conversationId = newConversation();
    const message = { id: "m1", conversationId, role: "assistant" as const, mode: "chat" as const, kind: "text" as const, content: "", proposals: [], status: "done" as const,
      error: null, createdAt: at, updatedAt: at, provider: "claude", usage: { total: 1 } };
    raw((connection) => connection.exec("CREATE TRIGGER falha BEFORE INSERT ON consumption_records BEGIN SELECT RAISE(ABORT, 'falha injetada'); END"));
    const before = db.consumption.list();
    expect(() => db.updateExecution(finished("e1", taskId, { usage: { total: 5 } }))).toThrow("falha injetada");
    expect(() => db.createExecution(attempt("e2", taskId))).toThrow("falha injetada");
    expect(() => db.saveConversationMessage(message)).toThrow("falha injetada");
    expect(db.getExecution("e1")).toMatchObject({ status: "running" });
    expect(db.getExecution("e2")).toBeNull();
    expect(db.getConversationMessage("m1")).toBeNull();
    expect(db.consumption.list()).toEqual(before);

    raw((connection) => connection.exec("DROP TRIGGER falha"));
    db.updateExecution(finished("e1", taskId, { usage: { total: 5 } }));
    expect(() => db.createExecution(attempt("e1", taskId))).toThrow();
    db.saveConversationMessage(message);
    expect(db.consumption.list().map(({ id, tokens }) => [id, tokens.total]).sort()).toEqual([["execution:e1", 5], ["message:m1", 1]]);
  });

  it("repetição, ordem trocada e reinício mantêm um registro por chamada", () => {
    const taskId = newTask();
    db.createExecution(attempt("e1", taskId));
    const running = db.consumption.list();
    db.updateExecution(finished("e1", taskId, { usage: { total: 5 } }));
    db.updateExecution(finished("e1", taskId, { usage: { total: 5 } }));
    const expected = db.consumption.list();
    db.consumption.record([...running, ...expected, { ...expected[0]!, source: "mirror", tokens: { ...unknown, total: 99 } }]);
    expect(db.consumption.list()).toEqual(expected);
    reopen();
    expect(db.consumption.list()).toEqual(expected);
    expect(consumptionTotals(db.consumption.list())).toMatchObject({ calls: 1, withoutTotal: 0 });
  });

  it("duas conexões gravam ao mesmo tempo sem perder nem duplicar, e a que não consegue não deixa nada pela metade", () => {
    const call = (callId: string) => startedCallConsumption({ callId, origin: "cli_run", model: null, startedAt: at }, "codex");
    const other = new Database(path, { timeout: 20 });
    const lock = new Database(path);
    try {
      const store = new SqliteConsumptionStore(other);
      for (let index = 0; index < 10; index += 1) { db.consumption.record([call(`a${index}`), call("mesma")]); store.record([call(`b${index}`), call("mesma")]); }
      expect(db.consumption.list()).toHaveLength(21);
      lock.exec("BEGIN IMMEDIATE");
      expect(() => store.record([call("x"), call("y")])).toThrow(/locked/);
      lock.exec("COMMIT");
      expect(store.list()).toHaveLength(21);
      store.record([call("x"), call("y")]);
      expect(db.consumption.list()).toHaveLength(23);
    } finally { other.close(); lock.close(); }
  });

  it("filtra por escopo e período e conserva os registros depois de apagar tarefas e conversas", () => {
    const [first, second] = [newTask(), newTask()];
    db.createExecution(finished("e1", first, { usage: { total: 1 } }));
    db.createExecution(finished("e2", second, { provider: "claude", startedAt: "2026-12-28T10:00:00.000Z", usage: { total: 2 } }));
    const conversationId = newConversation(null);
    db.saveConversationMessage({ id: "m1", conversationId, role: "assistant", mode: "chat", kind: "text", content: "CONTEUDO_PRIVADO", proposals: [], status: "done", error: null,
      createdAt: at, updatedAt: later, provider: "claude", model: "a", usage: { total: 3 } });
    const ids = (filter: Parameters<SqliteConsumptionStore["list"]>[0]) => db.consumption.list(filter).map(({ id }) => id);
    const check = () => {
      expect(ids({}).sort()).toEqual(["execution:e1", "execution:e2", "message:m1"]);
      expect(ids({ provider: "claude" }).sort()).toEqual(["execution:e2", "message:m1"]);
      expect(ids({ projectId: project.id }).sort()).toEqual(["execution:e1", "execution:e2"]);
      expect(ids({ since: at }).sort()).toEqual(["execution:e1", "message:m1"]);
      expect(ids({ until: at, projectId: project.id })).toEqual(["execution:e2"]);
      expect(ids({ areaId: "outra" })).toEqual([]);
    };
    check();
    db.deleteTask(first);
    db.deleteTask(second);
    db.deleteConversation(conversationId);
    expect(db.getExecution("e1")).toBeNull();
    check();
    reopen();
    check();
  });
});

describe("coordenação", () => {
  const subtask = (id: string, extra: Partial<CoordinationSubtask> = {}): CoordinationSubtask => ({ id, title: `Título ${id}`, objective: "OBJETIVO_PRIVADO", scope: "Texto", criteria: ["Pronto"],
    dependsOn: [], participant: alpha, ...extra });

  it("grava planejamento, texto, escrita, revisão e consolidação uma vez, iguais ao histórico atual", () => {
    const conversationId = newConversation();
    const runId = randomUUID();
    const taskId = newTask({ coordinationRunId: runId });
    db.createExecution(finished("w1", taskId, { provider: "claude", usage: { total: 7 } }));
    const item: Coordination = { id: "k1", conversationId, request: "PEDIDO_PRIVADO", references: [], revision: 1, status: "draft", notice: null, createdAt: at, updatedAt: at,
      plan: { coordinator: alpha, subtasks: [subtask("s1", { write: { areaId: "area", paths: ["."], editPolicy: "scope" }, reviewer: beta }), subtask("s2")] },
      planning: { participant: alpha, status: "done", startedAt: at, finishedAt: later, usage: { total: 4 } } };
    const turn = { status: "done" as const, startedAt: at, finishedAt: later };
    const run: CoordinationRun = { id: runId, coordinationId: "k1", revision: 1, plan: item.plan, references: [], status: "running", report: null, startedAt: at, finishedAt: null, results: [
      { subtaskId: "s1", content: "RESPOSTA_PRIVADA", error: null, ...turn, write: { areaId: "area", taskId, executionId: "w1", steps: [], files: [], conflicts: [] },
        review: { ...newReview(beta), ...turn, patch: "DIFF_PRIVADO", usage: { total: 3 } } },
      { subtaskId: "s2", content: "", error: null, status: "running", startedAt: at, finishedAt: null }] };
    db.createCoordination(item);
    db.startCoordinationRun({ ...item, status: "running" }, run);
    expect(db.consumption.get(consumptionId("text", runId, "s2"))).toMatchObject({ state: "running", coverage: "pending" });
    const ended: CoordinationRun = { ...run, status: "done", finishedAt: later, results: [run.results[0]!, { ...run.results[1]!, ...turn, usage: { total: 0 } }],
      consolidation: { participant: alpha, ...turn, usage: { total: 5 } } };
    db.saveCoordinationRun(ended);
    db.saveCoordinationRun(ended);

    const recorded = db.consumption.list();
    expect(recorded.map(({ origin, tokens }) => [origin, tokens.total]).sort()).toEqual([["coordination_consolidation", 5], ["coordination_planning", 4],
      ["coordination_review", 3], ["coordination_text", 0], ["coordination_write", 7]]);
    expect(db.consumption.get("execution:w1")).toMatchObject({ source: "primary", links: { taskId, executionId: "w1", coordinationId: "k1", coordinationRunId: runId, subtaskId: "s1" } });
    expect(consumptionTotals(recorded).tokens[0]).toMatchObject({ total: 19 });
    expect(usageHistory(db, { period: "all" }).totals.tokens[0]).toMatchObject({ total: 19 });
    expect(JSON.stringify(recorded)).not.toMatch(/PRIVAD/);
    db.deleteTask(taskId);
    db.deleteConversation(conversationId);
    expect(db.consumption.list()).toEqual(recorded);
  });

  it("guarda o uso de turnos reais, inclusive o que chega depois do cancelamento", async () => {
    const respond = vi.fn<GroupAcp["respond"]>(async ({ task, onText, onUsage, signal }) => {
      if (task.includes("Decomponha")) {
        onUsage?.({ input: 2, total: 3 });
        onText(JSON.stringify({ subtasks: [subtask("s1")] }));
        return;
      }
      await aborted(signal);
      await delay(30);
      onUsage?.({ output: 1, total: 9 });
    });
    const coordinations = createCoordinationService(db, service, { respond, options: async () => [{ id: "claude", label: "Claude", available: true, models: [{ id: "a", name: "Alpha" }] }] });
    const settled = () => vi.waitFor(() => expect(coordinations.hasActive()).toBe(false));
    const conversationId = newConversation();
    const { id } = await coordinations.create(conversationId, { id: randomUUID(), text: "Pedido", references: [], coordinator: alpha, draft: "model", confirmExternal: true }, true);
    await settled();
    expect(db.consumption.get(consumptionId("planning", id))).toMatchObject({ state: "completed", tokens: { input: 2, total: 3 } });
    await coordinations.approve(conversationId, id, { revision: 2, confirmExternal: true }, true);
    await vi.waitFor(() => expect(respond).toHaveBeenCalledTimes(2));
    coordinations.cancel(conversationId, id);
    await settled();
    const [run] = db.listCoordinationRuns(id);
    await vi.waitFor(() => expect(db.consumption.get(consumptionId("text", run!.id, "s1"))).toMatchObject({ state: "cancelled", coverage: "reported", tokens: { output: 1, total: 9 } }));
    expect(db.listCoordinationRuns(id)[0]!.results[0]).not.toHaveProperty("usage");
  });
});

describe("chat", () => {
  it("grava o chat individual e o grupo por ACP e por API, sem a demonstração e sem mexer no orçamento", async () => {
    const acp: GroupAcp = {
      options: async () => [{ id: "claude", label: "Claude", available: true, models: [{ id: "a", name: "Alpha" }, { id: "b", name: "Beta" }] }],
      respond: async ({ model, onText, onUsage, signal }) => {
        if (model === "b") { await aborted(signal); await delay(30); }
        onUsage?.({ total: model === "b" ? 8 : 6 });
        onText("RESPOSTA_PRIVADA");
      }
    };
    const api = (model: string, usage?: { total: number }): GroupChatResponder =>
      Object.assign(async ({ onText, onUsage }: Parameters<GroupChatResponder>[0]) => { if (usage) onUsage?.(usage); onText("RESPOSTA_PRIVADA"); }, { model });
    const conversations = new ConversationService(db, { models: async () => [{ id: "haiku", name: "Haiku" }],
      respond: async () => ({ text: "RESPOSTA_PRIVADA", model: "haiku", provider: "claude", usage: { input: 2, cacheWrite: 3, total: 13 } }) }, {
      catalog: () => ({ projects: [], agents: [] }), workspace: () => null, groupAcp: acp, groupLive: { claude: api("modelo-a"), codex: api("modelo-o", { total: 0 }) },
      groupDemo: { claude: async ({ onText }) => onText("demo"), codex: async ({ onText }) => onText("demo") }
    });
    const chat = conversations.create({ space: "chat" });
    const settled = () => vi.waitFor(() => expect(conversations.isActive(chat.id)).toBe(false));
    const both = [{ provider: "claude", task: "TAREFA_PRIVADA" }, { provider: "codex", task: "TAREFA_PRIVADA" }];
    await conversations.sendGroup(chat.id, { text: "Oi", assignments: both });
    await settled();
    expect(db.consumption.list()).toEqual([]);

    conversations.send(chat.id, "MENSAGEM_PRIVADA", "general");
    await settled();
    await conversations.sendGroup(chat.id, { text: "Oi", mode: "live", confirmExternal: true, assignments: both }, true);
    await settled();
    const { replies } = await conversations.sendGroup(chat.id, { text: "Oi", mode: "cli", confirmExternal: true,
      assignments: [{ provider: "claude", model: "a", task: "TAREFA_PRIVADA" }, { provider: "claude", model: "b", task: "TAREFA_PRIVADA" }] }, true);
    conversations.cancel(chat.id, replies[1]!.id);
    await settled();
    await vi.waitFor(() => expect(db.consumption.get(consumptionId("message", replies[1]!.id))).toMatchObject({ state: "cancelled", tokens: { total: 8 } }));

    const recorded = db.consumption.list();
    expect(recorded.map(({ origin, channel, provider, model, coverage, tokens }) => [origin, channel, provider, model, coverage, tokens.total])).toHaveLength(5);
    expect(recorded.map(({ origin, channel, provider, model, coverage, tokens }) => [origin, channel, provider, model, coverage, tokens.total])).toEqual(expect.arrayContaining([
      ["chat", "agent", "claude", "haiku", "reported", 13], ["group_chat", "api", "claude", "modelo-a", "unavailable", null], ["group_chat", "api", "codex", "modelo-o", "reported", 0],
      ["group_chat", "agent", "claude", "a", "reported", 6], ["group_chat", "agent", "claude", "b", "reported", 8]]));
    expect(db.getConversationMessage(replies[0]!.id)!.usage).toEqual({ total: 6 });
    expect(db.tokensFinishedSince("2000-01-01T00:00:00.000Z").size).toBe(0);
    expect(usageHistory(db, { period: "all" }).count).toBe(0);
    expect(JSON.stringify(recorded)).not.toMatch(/PRIVAD/);
    conversations.delete(chat.id);
    expect(db.consumption.list()).toEqual(recorded);
  });

  it("marca como interrompida a resposta que o reinício encerrou, e um clique posterior não vira chamada", () => {
    const conversationId = newConversation();
    const open = { id: "m1", conversationId, role: "assistant" as const, mode: "coordinator" as const, kind: "text" as const, content: "", proposals: [], status: "streaming" as const,
      error: null, createdAt: at, updatedAt: at, provider: "claude" };
    db.saveConversationMessage(open);
    expect(db.failStreamingConversationMessages("reinício", later)).toBe(1);
    const expected = db.consumption.list();
    expect(expected).toMatchObject([{ id: "message:m1", origin: "chat_coordinator", projectId: project.id, state: "interrupted", coverage: "unavailable" }]);
    db.saveConversationMessage({ ...open, status: "failed", updatedAt: "2026-12-30T00:00:00.000Z" });
    expect(db.consumption.list()).toEqual(expected);
  });
});

describe("chamadas sem registro próprio", () => {
  const adapterOf = (run: (request: AgentRunRequest) => Promise<AgentRunResult>): AgentAdapter => ({ provider: "claude", supportedTasks: new Set(["planning"]), run,
    health: async () => ({ provider: "claude", available: true, authenticated: true, detail: "teste" }) });
  const orchestrator = (run: Parameters<typeof adapterOf>[0]) => new Orchestrator(registryOf([adapterOf(run)], () => preferences()));
  const request = (extra: Partial<AgentRunRequest> = {}): AgentRunRequest => ({ cwd: temp, prompt: "PROMPT_PRIVADO", taskKind: "planning", ...extra });

  it("grava a sugestão do editor e a de commit antes do envio e a fecha com o mesmo id", async () => {
    const before: ConsumptionRecord[] = [];
    let response = '{"replacement":"SUBSTITUTO_PRIVADO"}';
    const suggestions = new CommitSuggestionService(db, {} as RepositoryPublisher, orchestrator(async ({ onUpdate }) => {
      before.push(...db.consumption.list().filter(({ state }) => state === "running"));
      onUpdate?.({ sessionId: "s", kind: "session_ready", payload: { configOptions: [{ id: "model", type: "select", currentValue: "ativo" }] } });
      return { provider: "claude", status: "success", response, durationMs: 2, usage: { total: 21 } };
    }), db.consumption);
    await suggestions.suggestEdit({ selection: "TRECHO_PRIVADO", instruction: "INSTRUCAO_PRIVADA" }, project.id);
    response = "inválida";
    await expect(suggestions.suggestSelection(project.id, [{ path: "ARQUIVO_PRIVADO", previousPath: null, kind: "modified", additions: 1, deletions: 0 }])).rejects.toThrow("sugestão válida");
    const recorded = db.consumption.list();
    expect(recorded).toHaveLength(2);
    expect(before.map(({ id, coverage }) => [id, coverage]).sort()).toEqual(recorded.map(({ id }) => [id, "pending"]).sort());
    // A refused text was consumed all the same.
    for (const origin of ["editor_suggestion", "commit_suggestion"]) {
      expect(recorded.find((item) => item.origin === origin)).toMatchObject({ projectId: project.id, provider: "claude", model: "ativo", state: "completed", tokens: { total: 21 } });
    }
    expect(JSON.stringify(recorded)).not.toMatch(/PRIVAD/);
  });

  it("distingue falha, cancelamento, exceção e recusa antes do envio", async () => {
    const controller = new AbortController();
    const failed = async (): Promise<AgentRunResult> => ({ provider: "claude", status: "error", response: "", durationMs: 1, error: "x", usage: { output: 0 } });
    await runRecorded(orchestrator(failed), request(), "claude", { origin: "cli_run" }, db.consumption);
    await runRecorded(orchestrator(async () => { controller.abort(); return failed(); }), request({ signal: controller.signal }), "claude", { origin: "cli_run" }, db.consumption);
    await expect(runAdapterRecorded(adapterOf(async () => { throw new Error("queda"); }), request(), { origin: "cross_review" }, db.consumption)).rejects.toThrow("queda");
    await expect(runRecorded(orchestrator(failed), request(), "inexistente", { origin: "cli_run" }, db.consumption)).rejects.toThrow();
    expect(db.consumption.list().map(({ origin, state, coverage }) => [origin, state, coverage]).sort()).toEqual([
      ["cli_run", "cancelled", "reported"], ["cli_run", "failed", "reported"], ["cross_review", "failed", "unavailable"]]);
  });

  it("uma falha ao gravar avisa uma vez e não muda a chamada", async () => {
    const warn = vi.fn();
    const outcome = await runRecorded(orchestrator(async () => ({ provider: "claude", status: "success", response: "ok", durationMs: 1 })), request(), "claude", { origin: "cli_run" },
      { record: () => { throw new Error("disco cheio"); } }, warn);
    expect(outcome.result).toMatchObject({ status: "success", response: "ok" });
    expect(warn.mock.calls).toEqual([[expect.stringContaining("disco cheio")]]);
  });

  it("fecha no início do host o que ficou aberto e ainda aceita o fim de uma chamada em andamento", async () => {
    let finish = () => {};
    const running = runAdapterRecorded(adapterOf(async () => {
      await new Promise<void>((resolve) => { finish = resolve; });
      return { provider: "claude", status: "success", response: "", durationMs: 1, usage: { total: 2 } };
    }), request(), { origin: "cli_run" }, db.consumption);
    expect(db.consumption.interruptOpenCalls(new Date().toISOString())).toBe(1);
    expect(db.consumption.interruptOpenCalls(new Date().toISOString())).toBe(0);
    expect(db.consumption.list()).toMatchObject([{ state: "interrupted", coverage: "unavailable" }]);
    finish();
    await running;
    expect(db.consumption.list()).toMatchObject([{ state: "completed", coverage: "reported", tokens: { total: 2 } }]);
  });
});

describe("pasta de dados da CLI", () => {
  const call = startedCallConsumption({ callId: "c1", origin: "cli_run", model: null, startedAt: at }, "codex");

  it("usa o banco existente da pasta atual e não cria nenhum fora de uma pasta configurada", async () => {
    const root = join(temp, "repositorio");
    await mkdir(root);
    expect(() => cliConsumption(root, {})!.record([call])).toThrow("ELEAZAR_CONTROL_ROOM_DATA_DIR");
    expect(existsSync(join(root, ".eleazar"))).toBe(false);
    new SqliteControlRoomStore(join(root, ".eleazar", "control-room.sqlite")).close();
    cliConsumption(root, {})!.record([call]);
    expect(raw((connection) => new SqliteConsumptionStore(connection).list(), join(root, ".eleazar", "control-room.sqlite"))).toEqual([call]);
    expect(db.consumption.list()).toEqual([]);
  });

  it("respeita a pasta configurada, com o banco aberto pelo host ou ainda inexistente", () => {
    cliConsumption(join(temp, "projeto"), { ELEAZAR_CONTROL_ROOM_DATA_DIR: temp })!.record([call]);
    expect(db.consumption.list()).toEqual([call]);
    cliConsumption(temp, { ELEAZAR_CONTROL_ROOM_DATA_DIR: "dados" })!.record([call]);
    expect(existsSync(join(temp, "dados", "control-room.sqlite"))).toBe(true);
    expect(existsSync(join(temp, ".eleazar"))).toBe(false);
  });

  it("não migra o banco de outra versão e pode ser desligada", () => {
    const env = { ELEAZAR_CONTROL_ROOM_DATA_DIR: temp };
    for (const [version, message] of [[5, "versão anterior"], [99, "versão mais nova"]] as const) {
      raw((connection) => connection.pragma(`user_version = ${version}`));
      expect(() => cliConsumption(temp, env)!.record([call])).toThrow(message);
      expect(raw((connection) => connection.pragma("user_version", { simple: true }))).toBe(version);
    }
    expect(db.consumption.list()).toEqual([]);
    expect(cliConsumption(temp, { ...env, ELEAZAR_CLI_CONSUMPTION: "off" })).toBeUndefined();
  });
});
