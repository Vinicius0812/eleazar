import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import Database from "better-sqlite3";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { cliConsumption } from "../src/cli-consumption.js";
import { runConsumptionCommand } from "../src/consumption-cli.js";
import { AutomationService } from "../src/control-room/automations.js";
import { CommitSuggestionService } from "../src/control-room/commit-suggestion.js";
import { createCoordinationService } from "../src/control-room/coordinations.js";
import { acquireHostLock } from "../src/control-room/host-lock.js";
import { createControlRoomApi } from "../src/control-room/local-api.js";
import { createLocalControlRoomService } from "../src/control-room/local-service.js";
import { codexCredits, ProviderStatusService } from "../src/control-room/provider-status.js";
import { ControlRoomTaskExecutor } from "../src/control-room/task-executor.js";
import { assessQuota } from "../src/core/automations.js";
import {
  budgetApplies, budgetPeriodBounds, evaluateBudgets, parseBudgetSettings, type BudgetRule, type BudgetSettings, type BudgetUsageRow, type ConsumptionView
} from "../src/core/consumption-budget.js";
import { callConsumption, type ConsumptionRecord } from "../src/core/consumption.js";
import { runRecorded } from "../src/core/consumption-recorder.js";
import type { AgentAdapter, AgentRunRequest, AgentRunResult, ProviderCatalog } from "../src/core/contracts.js";
import type { RepositoryPublisher, TaskExecution } from "../src/core/control-room.js";
import { ConversationService } from "../src/core/conversation-service.js";
import type { GroupAcp } from "../src/core/group-chat.js";
import { Orchestrator } from "../src/core/orchestrator.js";
import { usageHistory } from "../src/core/usage-history.js";
import { activateConsumption, deactivateConsumption } from "../src/persistence/consumption-history.js";
import { currentSchemaVersion } from "../src/persistence/control-room-migrations.js";
import { SqliteControlRoomStore } from "../src/persistence/sqlite-control-room-store.js";
import { SqliteConsumptionStore } from "../src/persistence/sqlite-consumption-store.js";
import { acpRegistry, preferences, registryOf } from "./helpers.js";

const at = "2026-12-29T10:00:00.000Z";
const later = "2026-12-29T10:05:00.000Z";
/** Inside the current day, week and month whenever the test runs: only the start of a period is compared. */
const always = "2100-01-01T00:00:00.000Z";
const known = ["codex", "claude", "antigravity"];

let temp: string;
let path: string;
let db: SqliteControlRoomStore;
let service: ReturnType<typeof createLocalControlRoomService>;
let project: ReturnType<typeof service.registerProject>;
const cleanup: Array<() => Promise<void>> = [];

beforeEach(async () => {
  temp = await mkdtemp(join(await realpath(tmpdir()), "eleazar-leituras-"));
  path = join(temp, "control-room.sqlite");
  db = new SqliteControlRoomStore(path);
  service = createLocalControlRoomService(db);
  await mkdir(join(temp, "projeto"));
  project = service.registerProject({ name: "PROJETO_PRIVADO", path: join(temp, "projeto"), isolation: "direct" });
});
afterEach(async () => {
  for (const close of cleanup.splice(0)) await close();
  db.close();
  await rm(temp, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

function raw<T>(work: (connection: Database.Database) => T): T {
  const connection = new Database(path);
  try { return work(connection); } finally { connection.close(); }
}
const newTask = () => service.createTask({ projectId: project.id, title: "Título", prompt: "PROMPT_PRIVADO", kind: "research" }).id;
const execution = (id: string, extra: Partial<TaskExecution> = {}): TaskExecution =>
  ({ id, taskId: newTask(), leaseId: id, provider: "codex", status: "completed", startedAt: at, finishedAt: later, summary: "ok", ...extra });
const call = (callId: string, total: number | null, extra: { provider?: string; projectId?: string; automationId?: string; finishedAt?: string } = {}): ConsumptionRecord =>
  callConsumption({ callId, origin: "cli_run", model: null, startedAt: at, finishedAt: extra.finishedAt ?? always, ...(extra.projectId ? { projectId: extra.projectId } : {}),
    ...(extra.automationId ? { links: { automationId: extra.automationId } } : {}) },
  { provider: extra.provider ?? "codex", status: "success", durationMs: 1, ...(total === null ? {} : { usage: { total } }) });
const rule = (limit: number, extra: Partial<BudgetRule> = {}): BudgetRule => ({ scope: "global", target: null, period: "daily", limit, ...extra });
const settings = (...rules: BudgetRule[]): BudgetSettings => ({ alerts: [70, 85], blockPercent: 90, rules });
const activate = (target: "history" | "budget" = "budget") => {
  activateConsumption(path, "history", known);
  if (target === "budget") activateConsumption(path, "budget", known);
};
/** Unified budgets on, with `rules` and one recorded call that already used 90 tokens of Codex or of `provider`. */
const spent = (rules: BudgetRule[], provider = "codex") => {
  db.consumption.record([call("gasto", 90, { provider, projectId: project.id })]);
  activate();
  db.saveBudgetSettings(settings(...rules));
};
const refused = /Bloqueado pelo orçamento.*Nada foi enviado/;

/** Two executions, one answer of the chat and one command of the terminal. */
function everyKind(): string {
  db.createExecution(execution("e1", { usage: { input: 10, output: 5, cacheWrite: 4, total: 19 } }));
  db.createExecution(execution("e2", { status: "failed", provider: "claude" }));
  const conversationId = randomUUID();
  db.createConversation({ id: conversationId, title: "Conversa", space: "code", projectId: project.id, createdAt: at, updatedAt: at });
  db.saveConversationMessage({ id: "m1", conversationId, role: "assistant", mode: "chat", kind: "text", content: "RESPOSTA_PRIVADA", proposals: [], status: "done", error: null,
    createdAt: at, updatedAt: later, provider: "claude", model: "haiku", usage: { total: 3 } });
  db.consumption.record([call("c1", null, { finishedAt: later })]);
  return conversationId;
}

describe("regras dos orçamentos", () => {
  const row = (tokens: number | null, extra: Partial<BudgetUsageRow> = {}, withoutTotal = 0): BudgetUsageRow => {
    const figures = { tokens, calls: 1, withoutTotal };
    return { provider: "codex", projectId: null, automationId: null, api: false, figures: { daily: figures, weekly: figures, monthly: figures, total: figures }, ...extra };
  };

  it("dia, semana e mês seguem o calendário do computador, com a semana na segunda-feira", () => {
    const start = (...date: [number, number, number]) => new Date(...date).toISOString();
    const wednesday = new Date(2026, 11, 30, 15);
    expect(budgetPeriodBounds("daily", wednesday)).toEqual({ since: start(2026, 11, 30), renewsAt: start(2026, 11, 31) });
    expect(budgetPeriodBounds("weekly", wednesday)).toEqual({ since: start(2026, 11, 28), renewsAt: start(2027, 0, 4) });
    expect(budgetPeriodBounds("weekly", new Date(2027, 0, 3, 23, 59)).since).toBe(start(2026, 11, 28));
    expect(budgetPeriodBounds("monthly", wednesday)).toEqual({ since: start(2026, 11, 1), renewsAt: start(2027, 0, 1) });
  });

  it.each([[69, "ok"], [70, "warning"], [85, "critical"], [89, "critical"], [90, "blocked"], [140, "blocked"]] as const)("com %i%% o estado é %s", (used, state) => {
    expect(evaluateBudgets(settings(rule(100)), [], [row(used)], new Date())[0]).toMatchObject({ used, percent: used, state });
  });

  it("não arredonda para cima nem trata desconhecido como zero ou como consumo", () => {
    const [status] = evaluateBudgets(settings(rule(100_000)), [], [row(89_999), row(null, {}, 2)], new Date());
    expect(status).toMatchObject({ used: 89_999, withoutTotal: 2, percent: 89.9, state: "critical" });
  });

  it("cada escopo só recebe o que é dele, e o cartão vira um orçamento diário do provedor", () => {
    const rows = [row(10, { projectId: "p" }), row(5, { provider: "claude", projectId: "p", automationId: "a" }), row(1, { provider: null })];
    const rules = [rule(100), rule(100, { scope: "provider", target: "codex" }), rule(100, { scope: "project", target: "p" }), rule(100, { scope: "automation", target: "a" })];
    expect(evaluateBudgets(settings(...rules), [{ provider: "claude", limit: 50 }], rows, new Date()).map(({ source, used }) => [source, used]))
      .toEqual([["rule", 16], ["rule", 10], ["rule", 15], ["rule", 5], ["card", 5]]);
    expect(budgetApplies(rules[1]!, { provider: null, projectId: "p" })).toBe(false);
  });

  it("recusa configuração incompleta, repetida ou fora dos limites", () => {
    expect(parseBudgetSettings(settings(rule(1)))).toEqual(settings(rule(1)));
    const invalid: unknown[] = [null, {}, { ...settings(), extra: 1 }, { ...settings(), alerts: [85, 70] }, { ...settings(), blockPercent: 80 }, { ...settings(), blockPercent: 101 },
      settings(rule(0)), settings(rule(1.5)), settings(rule(1, { target: "x" })), settings(rule(1, { scope: "project" })), settings(rule(1), rule(2)),
      settings(rule(1, { period: "yearly" as "daily" }))];
    for (const input of invalid) expect(() => parseBudgetSettings(input)).toThrow();
  });
});

describe("ativação e volta", () => {
  it("começa no legado, sem criar nada, e só ativa depois da importação conciliada, um passo por vez", () => {
    everyKind();
    const table = () => raw((connection) => connection.prepare("SELECT 1 FROM sqlite_master WHERE name = 'consumption_settings'").get());
    expect(db.consumptionView()).toMatchObject({ stage: "legacy", changedAt: null, budgets: [], budget: { alerts: [70, 85], blockPercent: 90, rules: [] } });
    expect([db.localUsage(), db.readUnifiedUsage({ since: null, projectId: null, areaId: null }), table()]).toEqual([null, null, undefined]);

    const records = db.consumption.list();
    raw((connection) => connection.exec("DELETE FROM consumption_records WHERE id = 'execution:e1'"));
    expect(() => activateConsumption(path, "history", known)).toThrow(expect.objectContaining({ code: "not_reconciled" }));
    expect(() => activateConsumption(path, "budget", known)).toThrow(expect.objectContaining({ code: "stage_order" }));
    expect(table()).toBeUndefined();

    db.consumption.record(records);
    expect(activateConsumption(path, "history", known)).toEqual({ changed: true, from: "legacy", stage: "history" });
    expect(activateConsumption(path, "history", known)).toMatchObject({ changed: false, stage: "history" });
    expect(activateConsumption(path, "budget", known)).toMatchObject({ changed: true, stage: "budget" });
    // The schema is the same, so an earlier build of this version still opens the database.
    expect(raw((connection) => connection.pragma("user_version", { simple: true }))).toBe(currentSchemaVersion);
  });

  it("volta ao legado com as mesmas leituras, sem apagar registros nem orçamentos", () => {
    everyKind();
    const now = new Date();
    const before = [usageHistory(db, { period: "all" }, now), db.tokensFinishedSince("")];
    const records = db.consumption.list();
    activate();
    db.saveBudgetSettings(settings(rule(10)));
    expect(usageHistory(db, { period: "all" }, now)).not.toEqual(before[0]);
    expect(deactivateConsumption(path, "history")).toMatchObject({ changed: true, from: "budget", stage: "history" });
    expect(db.budgetRefusal({ provider: "codex", projectId: null })).toBeNull();
    expect(deactivateConsumption(path)).toMatchObject({ stage: "legacy" });
    expect([usageHistory(db, { period: "all" }, now), db.tokensFinishedSince("")]).toEqual(before);
    expect(db.consumption.list()).toEqual(records);
    expect(db.consumptionView().budget.rules).toEqual([rule(10)]);
  });

  it("uma configuração ilegível recusa envios em vez de liberar, e a volta a substitui", () => {
    spent([rule(1_000)]);
    raw((connection) => connection.exec("UPDATE consumption_settings SET settings_json = '{quebrado'"));
    expect(() => db.budgetRefusal({ provider: "codex", projectId: null })).toThrow("ilegível");
    expect(() => activateConsumption(path, "history", known)).toThrow(expect.objectContaining({ code: "settings_unreadable" }));
    expect(deactivateConsumption(path)).toEqual({ changed: true, from: null, stage: "legacy" });
    expect(db.consumptionView().stage).toBe("legacy");
  });

  it("compara, ativa e desativa pela CLI, com o host fechado e sem dados privados", async () => {
    everyKind();
    const command = async (...args: string[]) => {
      const { exitCode, stdout } = await runConsumptionCommand({ args, json: true, dryRun: false, root: temp, env: { ELEAZAR_CONTROL_ROOM_DATA_DIR: temp } });
      return { exitCode, shown: stdout, body: JSON.parse(stdout) as Record<string, unknown> };
    };
    const compared = await command("compare");
    expect(compared.body).toMatchObject({ formatVersion: 1, ok: true, code: "compared", stage: "legacy", reconciled: true,
      readings: expect.arrayContaining([expect.objectContaining({ reading: "history", current: "legacy", unifiedFrom: "history" })]),
      history: expect.arrayContaining([{ period: "all", old: { calls: 2, withoutTotal: 1, tokens: 19 }, new: { calls: 4, withoutTotal: 2, tokens: 22 }, added: { calls: 2, withoutTotal: 1, tokens: 3 } }]) });
    expect(compared.shown).not.toMatch(/PRIVAD/);
    expect(compared.shown).not.toContain(project.id);

    const lock = acquireHostLock(temp);
    try { expect((await command("activate", "history")).body).toMatchObject({ ok: false, code: "data_in_use" }); } finally { lock.release(); }
    expect((await command("activate")).body).toMatchObject({ code: "invalid_usage" });
    expect((await command("activate", "budget")).body).toMatchObject({ code: "stage_order" });
    expect((await command("activate", "history")).body).toMatchObject({ code: "stage_changed", stage: "history" });
    expect((await command("activate", "budget")).body).toMatchObject({ code: "stage_changed", stage: "budget" });
    expect((await command("inspect")).body).toMatchObject({ stage: "budget" });
    expect((await command("deactivate", "budget")).body).toMatchObject({ stage: "history" });
    expect((await command("deactivate")).body).toMatchObject({ stage: "legacy" });
    expect((await command("deactivate")).body).toMatchObject({ code: "unchanged" });
  });
});

describe("histórico unificado", () => {
  it("inclui chat e terminal uma única vez, mantém desconhecido como desconhecido e preserva os filtros", () => {
    const conversationId = everyKind();
    const legacy = usageHistory(db, { period: "all" });
    expect(legacy).not.toHaveProperty("reading");
    expect(() => usageHistory(db, { period: "all", group: "tokens:cacheWrite" })).toThrow("leitura unificada");
    activate("history");

    const unified = usageHistory(db, { period: "all" });
    const total = (field: string, from = unified) => from.totals.tokens.find((item) => item.field === field);
    expect(legacy.totals.executions).toBe(2);
    expect(unified).toMatchObject({ reading: "unified", totals: { executions: 4, reported: 2, unavailable: 2 } });
    expect(total("total")).toEqual({ field: "total", total: 22, reported: 2 });
    expect(total("cacheWrite")).toEqual({ field: "cacheWrite", total: 4, reported: 1 });
    expect(total("thinking")).toEqual({ field: "thinking", total: null, reported: 0 });
    const item = (role: string) => usageHistory(db, { period: "all" }).items.find((entry) => entry.role === role);
    expect(item("task")).toMatchObject({ title: "Título", source: { kind: "execution" } });
    expect(item("chat")).toMatchObject({ usage: { total: 3 }, source: { kind: "conversation", conversationId } });
    expect(item("cli")).toMatchObject({ usage: null, coverage: "unavailable", source: { kind: "none" } });

    const count = (filter: Parameters<typeof usageHistory>[1]) => usageHistory(db, { period: "all", ...filter }).totals.executions;
    expect([count({ provider: "claude" }), count({ provider: "claude", model: "haiku" }), count({ model: "~" }), count({ projectId: project.id })]).toEqual([2, 1, 3, 3]);
    expect(usageHistory(db, { period: "all", group: "tokens:cacheWrite" }).items).toHaveLength(1);
    expect(usageHistory(db, { period: "24h" }, new Date("2027-06-01T00:00:00.000Z")).totals.executions).toBe(0);
    db.deleteConversation(conversationId);
    expect(item("chat")).toMatchObject({ usage: { total: 3 }, source: { kind: "none" } });
  });

  it("a prévia do estágio de histórico não bloqueia nem muda o orçamento legado", () => {
    db.consumption.record([call("gasto", 90)]);
    db.saveBudgetSettings(settings(rule(100)));
    expect(db.consumptionView().budgets).toEqual([]);
    activate("history");
    expect(db.consumptionView().budgets).toMatchObject([{ used: 90, state: "blocked" }]);
    expect(db.budgetRefusal({ provider: "codex", projectId: null })).toBeNull();
    expect(db.tokensFinishedSince("").size).toBe(0);
    activateConsumption(path, "budget", known);
    expect(db.tokensFinishedSince("").get("codex")).toBe(90);
    expect(db.budgetRefusal({ provider: "codex", projectId: null })).toMatch(refused);
  });
});

describe("cartões de provedores", () => {
  const adapter = (provider: string): AgentAdapter => ({ provider, supportedTasks: new Set(["planning"]), run: async () => { throw new Error("não usado"); },
    health: async () => ({ provider, available: true, authenticated: true, detail: "teste" }) });
  const statusOf = (credits: unknown = { hasCredits: true, unlimited: false, balance: "12.50" }) => {
    const registry = registryOf([adapter("codex"), adapter("claude")], (id) => db.getProviderPreferences(id));
    return new ProviderStatusService(new Orchestrator(registry), service, { read: async () => ({ usedPercent: 35, resetAt: null, windowDurationMins: 300, lifetimeTokens: null, todayTokens: null,
      windows: [{ name: "conta", usedPercent: 35, resetAt: null, durationMinutes: 300 }], credits: codexCredits(credits) }) });
  };

  it("separa consumo local, cota da conta e créditos, e mantém o formato legado antes da ativação", async () => {
    db.consumption.record([call("a", 90, { provider: "claude" }), call("b", null, { provider: "claude" }), call("c", 10)]);
    const before = await statusOf().list(true);
    for (const { usage } of before) for (const field of ["local", "budgets", "credits"]) expect(usage).not.toHaveProperty(field);
    activate("history");
    const listed = new Map((await statusOf().list(true)).map((item) => [item.provider, item.usage]));
    expect(listed.get("codex")).toMatchObject({ source: "codex_account", usedPercent: 35, credits: { hasCredits: true, balance: "12.50" }, local: { daily: { tokens: 10 } }, quota: { source: "account", usedPercent: 35 } });
    expect(listed.get("claude")).toMatchObject({ credits: null, quota: null, totalTokens: 90, local: { total: { tokens: 90, calls: 2, withoutTotal: 1 } } });
    expect(listed.get("claude")).not.toHaveProperty("budgets");
  });

  it("o orçamento bloqueado tira o provedor do Automático sem alterar a cota da conta", async () => {
    db.saveProviderPreferences("claude", preferences({ dailyTokenBudget: 100 }), at);
    db.consumption.record([call("a", 90, { provider: "claude" })]);
    expect(statusOf().quotaSignal("claude")).toEqual({ usedPercent: 0, source: "budget", resetAt: expect.any(String) });
    activate();
    const status = statusOf();
    expect(status.quotaSignal("claude")).toEqual({ usedPercent: 90, source: "budget", blocked: true, resetAt: expect.any(String) });
    const usage = new Map((await status.list(true)).map((item) => [item.provider, item.usage]));
    expect(usage.get("claude")).toMatchObject({ quota: { state: "exhausted", dailyTokenBudget: 100, budget: { source: "card", used: 90 } } });
    expect(usage.get("codex")).toMatchObject({ usedPercent: 35, quota: { source: "account", usedPercent: 35, state: "ok" } });

    const registry = registryOf([adapter("codex"), adapter("claude")], () => preferences());
    const orchestrator = new Orchestrator(registry);
    orchestrator.router.useQuota((provider) => status.quotaSignal(provider));
    const route = await orchestrator.router.route({ prompt: "planejar", taskKind: "planning" });
    expect(route.selected).toBe("codex");
    expect(route.candidates.find(({ provider }) => provider === "claude")).toMatchObject({ eligible: false, reasons: expect.arrayContaining(["orcamento local bloqueado"]) });
    // The operator's explicit choice is refused, never replaced.
    expect((await orchestrator.router.route({ prompt: "planejar", taskKind: "planning", preferredProvider: "claude" })).selected).toBeNull();
  });

  it("não interpreta créditos que não entende como ausência de créditos", () => {
    expect([codexCredits(undefined), codexCredits({ hasCredits: "sim" }), codexCredits({ hasCredits: false, unlimited: false, balance: null })])
      .toEqual([null, null, { hasCredits: false, unlimited: false, balance: null }]);
  });

  it("a reserva da automação usa o orçamento mais apertado do seu escopo, sem arredondar", async () => {
    db.consumption.record([call("a", 851, { automationId: "a1", projectId: project.id })]);
    activate();
    db.saveBudgetSettings(settings(rule(10_000), rule(1_000, { scope: "automation", target: "a1" })));
    const limits = { minQuotaPercent: 15 } as Parameters<typeof assessQuota>[2];
    const own = await statusOf().quotaReading("codex", { projectId: project.id, automationId: "a1" });
    expect(own).toMatchObject({ budgetUsedPercent: 85.1, budgetName: "orçamento diário da automação" });
    expect(assessQuota("Codex", own, limits)).toMatchObject({ code: "quota", reason: expect.stringContaining("orçamento diário da automação") });
    expect(assessQuota("Codex", await statusOf().quotaReading("codex", { projectId: project.id, automationId: "a2" }), limits)).toBeNull();
  });
});

describe("reutilização de leituras de orçamento", () => {
  it("observa a mudança de período, escritas locais, outra conexão e o encerramento da transação", () => {
    activate();
    db.saveBudgetSettings(settings(rule(100)));
    const day = new Date(2026, 11, 31, 12);
    const next = new Date(2027, 0, 1, 12);
    const amount = (id: string, total: number) => call(id, total, { finishedAt: day.toISOString() });
    const read = () => db.consumptionView(day).budgets[0]!;
    const reads = vi.spyOn(db.consumption, "usageRows");
    expect(read().used).toBe(0);
    expect(read().used).toBe(0);
    expect(reads).toHaveBeenCalledOnce();
    db.consumption.record([amount("local", 40)]);
    expect(read().used).toBe(40);
    expect(db.consumptionView(next).budgets[0]?.used).toBe(0);
    expect(read().used).toBe(40);
    raw((connection) => {
      const other = new SqliteConsumptionStore(connection);
      expect(other.view(day).budgets[0]?.used).toBe(40);
      expect(() => connection.transaction(() => {
        other.record([amount("temporário", 60)]);
        expect(other.view(day).budgets[0]?.state).toBe("blocked");
        throw new Error("desfazer");
      })()).toThrow("desfazer");
      expect(other.view(day).budgets[0]?.used).toBe(40);
      other.record([amount("externo", 51)]);
    });
    expect(read()).toMatchObject({ used: 91, state: "blocked" });
    expect(db.consumption.refusal({ provider: "codex", projectId: null }, day)).toMatch(refused);
  });

  it("invalida a previsão nula quando outra conexão completa o histórico sem duplicar chamadas", () => {
    activate();
    db.saveBudgetSettings(settings(rule(100)));
    const turn = { origin: "automation" as const, provider: "codex", projectId: project.id, model: "modelo", automationId: "a1" };
    const prior = (id: string) => ({ ...call(id, 20, { projectId: project.id, automationId: "a1", finishedAt: "2000-01-01T00:00:00.000Z" }),
      origin: turn.origin, model: turn.model });
    db.consumption.record([prior("a"), prior("b"), prior("b")]);
    const check = () => {
      const hold = db.reserveBudget(turn);
      try { return db.consumptionView().budgets[0]?.pending?.estimatedTokens; }
      finally { hold.release?.(); }
    };
    expect(check()).toBeNull();
    expect(check()).toBeNull();
    raw((connection) => new SqliteConsumptionStore(connection).record([prior("c")]));
    expect(check()).toBe(20);
    expect(() => db.consumption.admit([turn, turn], true)).toThrow("um turno por vez");
    expect(db.consumptionView().budgets[0]?.pending).toBeUndefined();
  });
});

describe("reservas de consumo no host", () => {
  const participant = { provider: "claude" as const, model: "a" };
  const text = () => ({ ...participant, origin: "coordination_text" as const, projectId: project.id });
  function history(origin: ConsumptionRecord["origin"], automationId?: string) {
    db.consumption.record([10, 20, 30].map((tokens, i) => ({
      ...call(origin + i, tokens, { projectId: project.id, finishedAt: "2000-01-01T00:00:00.000Z", ...(automationId ? { automationId } : {}) }),
      ...participant, origin
    })));
  }

  it("soma as estimativas do plano por escopo, sem reservar na prévia, e protege a margem de uma automação concorrente", () => {
    activate();
    history("coordination_text");
    history("coordination_consolidation");
    history("automation", "a1");
    db.saveBudgetSettings(settings(rule(65, { scope: "project", target: project.id }), rule(60, { scope: "automation", target: "a1" })));
    const end = { ...text(), origin: "coordination_consolidation" as const };
    expect(db.previewBudget([text(), text(), end]).refusal).toMatch(/do projeto.*84 estimados/);
    expect(db.previewBudget([text(), end]).refusal).toBeNull();
    expect(db.consumptionView().budgets[0]?.pending).toBeUndefined();
    const first = db.reserveBudget({ ...text(), origin: "automation", automationId: "a1", minQuotaPercent: 15 });
    expect(db.consumptionView().budgets).toMatchObject([
      { used: 0, pending: { calls: 1, estimatedTokens: 28, withoutEstimate: 0 } }, { used: 0, pending: { calls: 1 } }
    ]);
    expect(db.reserveBudget(text()).refusal).toMatch(/Reserva mínima da automação: 15%/);
    expect(db.previewBudget([{ ...text(), projectId: "outro" }]).refusal).toBeNull();
    first.release!();
    first.release!();
    expect(db.reserveBudget(text()).refusal).toBeNull();
    expect(db.consumptionView().budgets[1]?.pending).toBeUndefined();
  });

  it("não atribui um custo desconhecido, preserva o modo prévia e descarta reservas ao reabrir", () => {
    activate("history");
    db.saveBudgetSettings(settings(rule(100)));
    expect(db.reserveBudget(text()).release).toBeUndefined();
    activateConsumption(path, "budget", known);
    expect(db.previewBudget([text(), text()])).toMatchObject({ serial: true, refusal: null });
    const turn = db.reserveBudget(text());
    expect(db.consumptionView().budgets[0]?.pending?.withoutEstimate).toBe(1);
    expect(db.reserveBudget({ ...text(), provider: "codex" }).refusal).toMatch(/falta estimativa/);
    turn.release!();
    expect(db.reserveBudget(text()).refusal).toBeNull();
    db.close();
    db = new SqliteControlRoomStore(path);
    expect(db.consumptionView().budgets[0]?.pending).toBeUndefined();
  });

  it("não usa a reserva mínima como saldo para uma chamada sem previsão", () => {
    activate();
    db.saveBudgetSettings(settings(rule(100)));
    db.consumption.record([call("gasto", 85)]);
    const turn = { ...text(), origin: "automation" as const, automationId: "a1", minQuotaPercent: 15 };
    expect(db.reserveBudget(turn).refusal).toMatch(/sem estimativa.*Reserva mínima da automação: 15%/);
    expect(db.consumptionView().budgets[0]?.pending).toBeUndefined();
    expect(db.previewBudget([{ ...turn, minQuotaPercent: 14 }]).refusal).toBeNull();
  });

  function coordination(respond: GroupAcp["respond"]) {
    const coordinator = createCoordinationService(db, service, { respond, options: async () => [
      { id: "claude", label: "Claude", available: true, models: [{ id: "a", name: "Alpha" }] }
    ] });
    cleanup.unshift(() => coordinator.closeAll());
    const conversationId = randomUUID();
    db.createConversation({ id: conversationId, title: "Conversa", space: "code", projectId: project.id, createdAt: at, updatedAt: at });
    return { coordinator, conversationId, create: (draft: "manual" | "model") => coordinator.create(conversationId, {
      id: randomUUID(), text: "Pedido", references: [], coordinator: participant, draft, confirmExternal: true
    }, true) };
  }

  it("recusa o conjunto antes da primeira subtarefa e só permite uma nova aprovação explícita", async () => {
    activate();
    history("coordination_text");
    history("coordination_consolidation");
    db.saveBudgetSettings(settings(rule(60)));
    const respond = vi.fn<GroupAcp["respond"]>(async () => {});
    const { coordinator, conversationId, create } = coordination(respond);
    const { id } = await create("manual");
    await expect(coordinator.approve(conversationId, id, { revision: 1, confirmExternal: true }, true)).rejects.toThrow(/56 estimados/);
    db.saveBudgetSettings(settings(rule(100)));
    expect(db.listCoordinationRuns(id)).toHaveLength(0);
    expect(respond).not.toHaveBeenCalled();
  });

  it("planejamento sem estimativa ocupa a margem até o cancelamento, mesmo com transporte travado", async () => {
    activate();
    db.saveBudgetSettings(settings(rule(100)));
    const respond = vi.fn<GroupAcp["respond"]>(() => new Promise(() => {}));
    const { coordinator, conversationId, create } = coordination(respond);
    const { id } = await create("model");
    expect(respond).toHaveBeenCalledOnce();
    expect(db.reserveBudget(text()).refusal).toMatch(/falta estimativa/);
    coordinator.cancel(conversationId, id);
    await vi.waitFor(() => expect(coordinator.hasActive()).toBe(false));
    expect(db.consumptionView().budgets[0]?.pending).toBeUndefined();
    expect(respond).toHaveBeenCalledOnce();
  });

  it("serializa subtarefas sem histórico e contabiliza o retorno antes de admitir a próxima", async () => {
    activate();
    db.saveBudgetSettings(settings(rule(100)));
    const respond = vi.fn<GroupAcp["respond"]>(async ({ onUsage, onText }) => {
      expect(db.consumptionView().budgets[0]?.pending).toMatchObject({ calls: 1, withoutEstimate: 1 });
      onUsage?.({ total: 94 });
      onText("ok");
    });
    const { coordinator, conversationId, create } = coordination(respond);
    const { id, plan } = await create("manual");
    await coordinator.save(conversationId, id, { expectedRevision: 1, plan: { ...plan, subtasks: [...plan.subtasks, { ...plan.subtasks[0], id: "s2" }] } }, true);
    await coordinator.approve(conversationId, id, { revision: 2, confirmExternal: true }, true);
    await vi.waitFor(() => expect(coordinator.hasActive()).toBe(false));
    expect(respond).toHaveBeenCalledOnce();
    expect(db.listCoordinationRuns(id)[0]).toMatchObject({ status: "partial", results: [
      { status: "done" }, { status: "failed", error: expect.stringMatching(refused) }
    ] });
    expect(db.consumption.list().filter((item) => item.coverage === "not_started")).toHaveLength(2);
    expect(db.consumptionView().budgets[0]).toMatchObject({ used: 94, withoutTotal: 0 });
    expect(db.consumptionView().budgets[0]?.pending).toBeUndefined();
  });
});

describe("bloqueios antes do envio", () => {
  function host() {
    const registry = acpRegistry({}, (id) => db.getProviderPreferences(id) ?? preferences());
    const run = vi.fn(async (_request: AgentRunRequest): Promise<Omit<AgentRunResult, "provider">> => ({ status: "success", response: "ok", durationMs: 1, usage: { total: 1 } }));
    for (const { adapter } of registry.list()) {
      adapter.run = async (request) => ({ provider: adapter.provider, ...await run(request) });
      adapter.catalog = async (): Promise<ProviderCatalog> => ({ runtime: { path: "fake", version: "1", source: "test" }, protocolVersion: 1, settings: [],
        defaultModel: "base", models: [{ id: "base", name: "Base" }], capabilities: { loadSession: true } });
    }
    const executor = new ControlRoomTaskExecutor(service, new Orchestrator(registry), registry);
    cleanup.push(() => executor.closeAll("fim do teste"));
    return { executor, run };
  }

  it("tarefa: recusa antes de reservar, e outro escopo continua livre", async () => {
    spent([rule(100, { scope: "provider", target: "codex" })]);
    const { executor, run } = host();
    const taskId = newTask();
    await expect(executor.start(taskId, "codex")).rejects.toThrow(refused);
    expect(run).not.toHaveBeenCalled();
    expect(db.getTask(taskId)).toMatchObject({ status: "queued" });
    expect(db.listExecutions(taskId)).toEqual([]);
    await executor.start(taskId, "claude");
    await vi.waitFor(() => expect(executor.hasActiveRuns()).toBe(false), { timeout: 5_000 });
    expect(run).toHaveBeenCalledOnce();
  });

  it("automação manual respeita reservas em outro fluxo e libera a sua mesmo se o agente falhar", async () => {
    const { executor, run } = host();
    const automations = new AutomationService({ store: db.automations, service, executor, now: () => new Date(at), blocked: () => false,
      quota: async () => ({ windows: [{ name: "conta", usedPercent: 10, resetAt: null, durationMinutes: 300 }], budgetUsedPercent: null }) });
    cleanup.unshift(() => automations.close());
    automations.start(0);
    const { id } = automations.create({ name: "Diária", projectId: project.id, directoryId: project.directories[0]!.id, prompt: "Analise", provider: "codex", schedule: { type: "daily", time: "11:00", timeZone: "UTC" } });
    activate();
    db.saveBudgetSettings(settings(rule(100)));
    const planner = db.reserveBudget({ origin: "coordination_planning", projectId: project.id, provider: "claude", model: "a" });
    automations.runNow(id);
    await vi.waitFor(() => { automations.tick(); expect(automations.runs(id)[0]).toMatchObject({
      status: "skipped", reasonCode: "quota", reason: expect.stringMatching(/falta estimativa/), taskId: null
    }); });
    expect(run).not.toHaveBeenCalled();
    planner.release!();
    let pending;
    run.mockImplementationOnce(async () => {
      pending = db.consumptionView().budgets[0]?.pending;
      throw new Error("falha simulada");
    });
    automations.runNow(id);
    await vi.waitFor(() => { automations.tick(); expect(automations.runs(id).some((item) => item.status === "failed")).toBe(true); }, { timeout: 5_000 });
    expect(run).toHaveBeenCalledOnce();
    expect(pending).toMatchObject({ calls: 1, withoutEstimate: 1 });
    expect(db.consumptionView().budgets[0]?.pending).toBeUndefined();
  });

  it("automação: não cria tarefa quando o orçamento dela está bloqueado", async () => {
    const { executor, run } = host();
    const automations = new AutomationService({ store: db.automations, service, executor, now: () => new Date(at), blocked: () => false,
      quota: async () => ({ windows: [{ name: "conta", usedPercent: 10, resetAt: null, durationMinutes: 300 }], budgetUsedPercent: null }) });
    cleanup.unshift(() => automations.close());
    automations.start(0);
    const { id } = automations.create({ name: "Diária", projectId: project.id, directoryId: project.directories[0]!.id, prompt: "Analise", provider: "codex", schedule: { type: "daily", time: "11:00", timeZone: "UTC" } });
    db.consumption.record([call("gasto", 90, { automationId: id })]);
    activate();
    db.saveBudgetSettings(settings(rule(100, { scope: "automation", target: id })));
    automations.runNow(id);
    await vi.waitFor(() => { automations.tick(); expect(automations.runs(id)[0]).toMatchObject({ status: "skipped", reasonCode: "quota", taskId: null }); }, { timeout: 5_000 });
    expect(run).not.toHaveBeenCalled();
    expect(db.listTasks()).toEqual([]);
  });

  it("chat e grupo: nada é salvo nem enviado, e um participante bloqueado para a rodada inteira", async () => {
    spent([rule(100, { scope: "provider", target: "claude" })], "claude");
    const respond = vi.fn(async () => ({ text: "ok", model: "haiku", provider: "claude" }));
    const live = vi.fn(async () => {});
    const conversations = new ConversationService(db, { models: async () => [{ id: "haiku", name: "Haiku" }], respond }, { catalog: () => ({ projects: [], agents: [] }), workspace: () => null,
      groupLive: { claude: Object.assign(live, { model: "a" }), codex: Object.assign(live, { model: "o" }) } });
    const chat = conversations.create({ space: "chat" });
    expect(() => conversations.send(chat.id, "Oi", "general")).toThrow(refused);
    await expect(conversations.sendGroup(chat.id, { text: "Oi", mode: "live", confirmExternal: true,
      assignments: [{ provider: "codex", task: "A" }, { provider: "claude", task: "B" }] }, true)).rejects.toThrow(refused);
    expect([respond.mock.calls.length, live.mock.calls.length, db.listConversationMessages(chat.id).length]).toEqual([0, 0, 0]);
    deactivateConsumption(path);
    conversations.send(chat.id, "Oi", "general");
    await vi.waitFor(() => expect(conversations.isActive(chat.id)).toBe(false));
    expect(respond).toHaveBeenCalledOnce();
  });

  it("coordenação: recusa o plano por modelo e interrompe os turnos seguintes quando o limite é atingido no meio", async () => {
    activate();
    db.saveBudgetSettings(settings(rule(100, { scope: "project", target: project.id })));
    const respond = vi.fn<GroupAcp["respond"]>(async ({ onText, onUsage }) => { onUsage?.({ total: 95 }); onText("resposta"); });
    const coordinations = createCoordinationService(db, service, { respond, options: async () => [{ id: "claude", label: "Claude", available: true, models: [{ id: "a", name: "Alpha" }] }] });
    const coordinator = { provider: "claude" as const, model: "a" };
    const conversationId = randomUUID();
    db.createConversation({ id: conversationId, title: "Conversa", space: "code", projectId: project.id, createdAt: at, updatedAt: at });
    const create = (draft: "manual" | "model") => coordinations.create(conversationId, { id: randomUUID(), text: "Pedido", references: [], coordinator, draft, confirmExternal: true }, true);
    const { id } = await create("manual");
    await coordinations.approve(conversationId, id, { revision: 1, confirmExternal: true }, true);
    await vi.waitFor(() => expect(coordinations.hasActive()).toBe(false));
    // The subtask used 95 of 100, so the consolidation is not sent.
    expect(respond).toHaveBeenCalledOnce();
    expect(db.listCoordinationRuns(id)[0]).toMatchObject({ status: "partial", results: [{ status: "done" }], consolidation: { status: "failed" }, report: { error: expect.stringMatching(refused) } });
    await expect(create("model")).rejects.toThrow(refused);
    expect(respond).toHaveBeenCalledOnce();
  });

  it("sugestões e terminal: mostram o motivo e não deixam registro de uma chamada que não aconteceu", async () => {
    spent([rule(100, { scope: "provider", target: "claude" }), rule(100, { scope: "project", target: project.id })], "claude");
    const run = vi.fn(async (): Promise<AgentRunResult> => ({ provider: "claude", status: "success", response: "{}", durationMs: 1 }));
    const orchestrator = new Orchestrator(registryOf([{ provider: "claude", supportedTasks: new Set(["planning"]), run,
      health: async () => ({ provider: "claude", available: true, authenticated: true, detail: "teste" }) }], () => preferences()));
    const suggestions = new CommitSuggestionService(db, {} as RepositoryPublisher, orchestrator, db.consumption);
    await expect(suggestions.suggestEdit({ selection: "a", instruction: "b" }, project.id)).rejects.toThrow(refused);
    await expect(suggestions.suggestSelection(project.id, [{ path: "a", previousPath: null, kind: "modified", additions: 1, deletions: 0 }])).rejects.toThrow(refused);
    const sink = cliConsumption(temp, { ELEAZAR_CONTROL_ROOM_DATA_DIR: temp })!;
    await expect(runRecorded(orchestrator, { cwd: temp, prompt: "x", taskKind: "planning" }, "claude", { origin: "cli_run" }, sink)).rejects.toThrow(refused);
    expect(cliConsumption(join(temp, "projeto"), {})!.refusal!({ provider: "claude", projectId: null })).toBeNull();
    expect(run).not.toHaveBeenCalled();
    expect(db.consumption.list()).toHaveLength(1);
  });
});

describe("API", () => {
  it("lê o estágio, salva orçamentos validados e não oferece a ativação", async () => {
    const server = createControlRoomApi({ service });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    cleanup.unshift(() => new Promise<void>((resolve) => { server.close(() => resolve()); server.closeAllConnections(); }));
    const root = `http://127.0.0.1:${(server.address() as { port: number }).port}/api/control-room/consumption`;
    const save = (body: unknown) => fetch(`${root}/budget`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
    const read = async () => await (await fetch(root)).json() as ConsumptionView;
    expect(await read()).toMatchObject({ stage: "legacy", budgets: [] });

    const budget = settings(rule(100), rule(50, { scope: "project", target: project.id }));
    const saved = await save({ budget });
    expect(saved.status).toBe(200);
    expect(saved.headers.get("cache-control")).toBe("no-store");
    expect(await saved.json()).toMatchObject({ stage: "legacy", budget });
    expect((await save({ budget: { ...budget, blockPercent: 0 } })).status).toBe(400);
    expect((await save({ budget: settings(rule(1, { scope: "project", target: "outro" })) })).status).toBe(404);
    expect((await save({ budget: settings(rule(1, { scope: "automation", target: "outra" })) })).status).toBe(404);
    expect((await save({ budget, stage: "budget" })).ok).toBe(false);
    expect((await fetch(root, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" })).status).toBe(404);
    expect(await read()).toMatchObject({ stage: "legacy", budget });

    db.consumption.record([call("gasto", 75)]);
    activate();
    expect((await read()).budgets.map(({ scope, used, state }) => [scope, used, state])).toEqual([["global", 75, "warning"], ["project", 0, "ok"]]);
    const hold = db.reserveBudget({ provider: "codex", origin: "automation", model: null, projectId: null });
    expect((await read()).budgets[0]).toMatchObject({ used: 75, pending: { calls: 1, estimatedTokens: null, withoutEstimate: 1 } });
    expect((await read()).budgets[1]?.pending).toBeUndefined();
    hold.release!();
    expect((await read()).budgets[0]?.pending).toBeUndefined();
  });
});
