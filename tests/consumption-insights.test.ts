import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { createControlRoomApi } from "../src/control-room/local-api.js";
import { createLocalControlRoomService } from "../src/control-room/local-service.js";
import { defaultConsumptionSettings, type BudgetRule, type BudgetStatus } from "../src/core/consumption-budget.js";
import type { ConsumptionCenter, ConsumptionFact } from "../src/core/consumption-center-types.js";
import type { BudgetActivity, Charge, ConsumptionPlan, PriceInput, PriceVersion } from "../src/core/consumption-insights-types.js";
import { consumptionInsights, costReader, parseCharge, parsePrice, priceStart, projectBudget } from "../src/core/consumption-insights.js";
import { callConsumption, consumptionTokens } from "../src/core/consumption.js";
import { activateConsumption } from "../src/persistence/consumption-history.js";
import { SqliteControlRoomStore } from "../src/persistence/sqlite-control-room-store.js";

/** Wednesday, in the local calendar. */
const now = new Date(2026, 11, 30, 15);
const iso = (day: number, hour = 9) => new Date(2026, 11, day, hour).toISOString();
const fact = (usage: object | null, extra: Partial<ConsumptionFact> = {}): ConsumptionFact => ({
  at: iso(29), projectId: "p1", areaId: null, provider: "codex", model: "m1", agentId: null, purpose: null, origin: "task", taskId: null, executionId: null, automationId: null, coordinationId: null,
  coverage: usage ? "reported" : "unavailable", tokens: consumptionTokens(usage), state: "completed", durationMs: null, channel: "agent", taskCompleted: null, ...extra
});
const price = (extra: Partial<PriceInput> = {}): PriceInput => ({ provider: "codex", model: "m1", channel: "agent", billing: "subscription", currency: "USD",
  rates: { input: 2, output: 10, cacheRead: 1, cacheWrite: null }, effectiveFrom: null, ...extra });
let nextId = 0;
const version = (from: string, extra: Partial<PriceInput> = {}): PriceVersion => ({ ...price(extra), id: ++nextId, effectiveFrom: from, recordedAt: from });
const million = 1_000_000;

function read(facts: ConsumptionFact[], plan: Partial<ConsumptionPlan> = {}, provider?: string) {
  return consumptionInsights({ facts, range: { since: iso(1, 0), until: iso(31, 0) }, provider, now, nameOf: () => (key) => `Nome ${key}`,
    plan: { prices: [], charges: [], activity: [], events: [], view: { ...defaultConsumptionSettings(), budgets: [] }, ...plan } });
}

describe("preços", () => {
  it("usa o preço em vigor na data da chamada, e um novo não altera o cálculo antigo", () => {
    const old = version(iso(1));
    const call = fact({ input: million, output: million, cacheRead: 0 });
    const amount = (prices: PriceVersion[], item = call) => costReader(prices)(item);
    expect(amount([old])).toMatchObject({ amount: 12, partial: false });
    const next = version(iso(30), { rates: { input: 20, output: 100, cacheRead: null, cacheWrite: null } });
    expect(amount([next, old])).toMatchObject({ amount: 12 });
    expect(amount([next, old], { ...call, at: iso(30, 10) })).toMatchObject({ amount: 120 });
    expect(amount([old, version(iso(30), { rates: null })], { ...call, at: iso(30, 10) })).toEqual({ missing: "no_price" });
    // The last one recorded for the same start wins, which corrects a scheduled price.
    expect(amount([next, version(iso(30), { rates: { input: 1, output: 1, cacheRead: null, cacheWrite: null } })], { ...call, at: iso(30, 10) })).toMatchObject({ amount: 2 });
  });

  it("só aceita o passado onde ainda não havia preço", () => {
    const first = version(iso(10));
    const start = (from: string | null, extra: Partial<PriceInput> = {}) => priceStart([first], price({ effectiveFrom: from, ...extra }), now);
    expect(priceStart([], price({ effectiveFrom: iso(1) }), now)).toBe(iso(1));
    expect(start(iso(5))).toBe(iso(5));
    expect(start(null)).toBe(now.toISOString());
    expect(start(iso(31))).toBe(iso(31));
    expect(start(iso(20), { channel: "api", billing: "api" })).toBe(iso(20));
    expect(() => start(iso(10))).toThrow(expect.objectContaining({ statusCode: 409 }));
    expect(() => start(iso(20))).toThrow(expect.objectContaining({ statusCode: 409 }));
  });

  it("recusa preços e cobranças incompletos ou inválidos", () => {
    expect(parsePrice(price())).toEqual(price());
    const rates = { input: 1, output: 1, cacheRead: null, cacheWrite: null };
    for (const input of [null, {}, { ...price(), extra: 1 }, price({ currency: "usd" }), price({ model: " " }), price({ provider: "~" }), price({ channel: "api" }), price({ effectiveFrom: "ontem" }),
      price({ rates: { ...rates, input: -1 } }), price({ rates: { ...rates, output: Number.NaN } }), { ...price(), rates: { input: 1, output: 1 } }]) {
      expect(() => parsePrice(input)).toThrow(expect.objectContaining({ statusCode: 400 }));
    }
    const charge = { provider: "claude", billing: "subscription", amount: 20, currency: "BRL", chargedOn: "2026-12-05" };
    expect(parseCharge(charge)).toEqual(charge);
    for (const extra of [{ amount: -1 }, { chargedOn: "2026-02-30" }, { billing: "cli" }, { currency: "R$" }, { x: 1 }]) expect(() => parseCharge({ ...charge, ...extra })).toThrow();
  });
});

describe("custos", () => {
  it("cobra o cache uma vez, não soma o raciocínio e marca como mínimo o que ficou sem preço", () => {
    const cost = costReader([version(iso(1))]);
    expect(cost(fact({ input: million, output: million, thinking: million, cacheRead: million, total: 3 * million }))).toMatchObject({ amount: 13, partial: false });
    expect(cost(fact({ input: million, output: 0, cacheRead: 0, cacheWrite: 5 }))).toMatchObject({ amount: 2, partial: true });
    expect(cost(fact({ input: million, output: 0 }))).toMatchObject({ amount: 2, partial: true });
  });

  it("explica cada chamada sem custo em vez de tratá-la como zero", () => {
    const { costs, unpriced } = read([
      fact({ total: 5 }), fact({ input: 1, output: 1 }, { model: null }), fact({ input: 1, output: 1 }, { at: null }), fact({ input: 1, output: 1 }, { model: "m2" }), fact(null, { coverage: "not_started" }),
      fact({ input: 1, output: 1, cacheRead: 1 }, { provider: "antigravity" }), fact({ input: 1, output: 1 }, { channel: "api" })
    ], { prices: [version(iso(1)), version(iso(1), { provider: "antigravity" })] });
    expect(costs.total).toEqual({ calls: 6, priced: 0, amounts: [], missing: { no_model: 1, undated: 1, no_price: 2, no_breakdown: 1, composition: 1 } });
    expect(unpriced).toMatchObject({ count: 2, items: expect.arrayContaining([{ provider: "codex", model: "m1", channel: "api", calls: 1 }]) });
  });

  it("não soma moedas nem formas de cobrança e agrupa por provedor, projeto e tarefa", () => {
    const usage = { input: million, output: 0, cacheRead: 0 };
    const { costs } = read([fact(usage, { taskId: "t1" }), fact(usage, { channel: "api", projectId: "p2" }), fact(usage, { provider: "claude", projectId: null })],
      { prices: [version(iso(1)), version(iso(1), { channel: "api", billing: "api" }), version(iso(1), { provider: "claude", billing: "credits", currency: "BRL" })] });
    expect(costs.total.amounts.map(({ billing, currency, amount }) => [billing, currency, amount])).toEqual([["subscription", "USD", 2], ["api", "USD", 2], ["credits", "BRL", 2]]);
    expect(costs.providers.items.map(({ key }) => key)).toEqual(["codex", "claude"]);
    expect(costs.projects.items.map(({ key }) => key).sort()).toEqual(["p1", "p2", "~"]);
    expect(costs.tasks.items.find(({ key }) => key === "t1")).toMatchObject({ label: "Nome t1", costs: { priced: 1 } });
  });

  it("mantém as cobranças reais à parte, pelo período e pelo provedor", () => {
    const charge = (id: number, extra: Partial<Charge>): Charge => ({ id, provider: "claude", billing: "subscription", amount: 20, currency: "USD", chargedOn: "2026-12-05", recordedAt: iso(5), ...extra });
    const charges = [charge(1, {}), charge(2, { chargedOn: "2026-11-30" }), charge(3, { chargedOn: "2026-12-30", amount: 5 }), charge(4, { provider: "codex", billing: "credits" }), charge(5, { chargedOn: "2026-12-31" })];
    const result = read([], { charges }, "claude");
    expect(result.charges).toMatchObject({ items: [{ id: 1 }, { id: 3 }], totals: [{ billing: "subscription", currency: "USD", amount: 25 }] });
    expect(result.costs.total.amounts).toEqual([]);
  });
});

describe("eficiência", () => {
  it("calcula cada indicador só sobre a própria base", () => {
    const done = { taskId: "t1", taskCompleted: true };
    const { efficiency } = read([
      fact({ total: 100, input: 60, output: 20, cacheRead: 20 }, { ...done, executionId: "e1", at: iso(28), state: "failed" }),
      fact({ total: 300, input: 100, output: 180, cacheRead: 20 }, { ...done, executionId: "e2", durationMs: 4_000 }),
      fact(null, { taskId: "t2", taskCompleted: true, executionId: "e3" }),
      fact({ total: 50 }, { taskId: "t3", taskCompleted: false, executionId: "e4", state: "cancelled" }),
      fact({ total: 50 }, { state: "interrupted" }), fact(null, { coverage: "not_started", state: "failed" })
    ], { prices: [version(iso(1))] });
    expect(efficiency).toMatchObject({
      tasks: { total: 3, completed: 2 }, tokensPerCompletedTask: { value: 400, tasks: 1 }, costPerCompletedTask: [{ billing: "subscription", currency: "USD", tasks: 1 }],
      success: { completed: 2, failed: 1, cancelled: 1, interrupted: 1 }, duration: { averageMs: 4_000, measured: 1, completed: 2 },
      rework: { tasks: 3, repeated: 1, extraExecutions: 1, extraTokens: 300, extraWithoutTotal: 0 }, cache: { read: 40, base: 200, rate: 0.2, calls: 2 },
      waste: { calls: 1, tokens: 100, withoutTotal: 0, share: 0.2 }
    });
    expect(efficiency.success.rate).toBeCloseTo(2 / 3);
  });

  it("sem base, devolve nulo e nunca zero", () => {
    expect(read([]).efficiency).toMatchObject({ tokensPerCompletedTask: { value: null }, costPerCompletedTask: [], success: { rate: null }, duration: { averageMs: null }, rework: { extraTokens: null },
      cache: { rate: null }, waste: { tokens: null, share: null } });
  });
});

describe("projeção e recomendações", () => {
  const status = (used: number, extra: Partial<BudgetStatus> = {}): BudgetStatus => ({ scope: "global", target: null, period: "weekly", limit: 1_000, source: "rule", used, withoutTotal: 0, percent: used / 10, state: "ok",
    since: iso(28, 0), renewsAt: new Date(2027, 0, 4).toISOString(), ...extra });
  const activity = (...days: number[]): BudgetActivity[] => days.map((day) => ({ provider: "codex", projectId: "p1", automationId: null, at: iso(day) }));

  it("só projeta com chamadas suficientes em dias diferentes", () => {
    expect(projectBudget(status(630), activity(28, 28, 29, 30), 90, now)).toEqual({ state: "insufficient", calls: 4, slots: 3 });
    expect(projectBudget(status(630), activity(28, 28, 28, 29, 29), 90, now)).toEqual({ state: "insufficient", calls: 5, slots: 2 });
    expect(projectBudget(status(630, { scope: "project", target: "p2" }), activity(28, 28, 29, 29, 30), 90, now)).toMatchObject({ state: "insufficient", calls: 0 });
    // 630 tokens in 63 hours: the 270 that are left until the block take 27 hours.
    expect(projectBudget(status(630), activity(28, 28, 29, 29, 30), 90, now)).toEqual({ state: "estimate", calls: 5, slots: 3, tokensPerDay: 240, reachesAt: new Date(now.getTime() + 27 * 3_600_000).toISOString(), minimum: false });
    expect(projectBudget(status(63, { withoutTotal: 1 }), activity(28, 28, 29, 29, 30), 90, now)).toMatchObject({ state: "estimate", reachesAt: null, minimum: true });
    expect(projectBudget(status(900, { state: "blocked" }), [], 90, now)).toEqual({ state: "reached" });
  });

  it("destaca projetos de alto consumo e só recomenda com base suficiente", () => {
    const many = (count: number, projectId: string, total: number, extra: Partial<ConsumptionFact> = {}) => Array.from({ length: count }, () => fact({ total }, { projectId, ...extra }));
    const rule: BudgetRule = { scope: "project", target: "p1", period: "daily", limit: 10 };
    const settings = defaultConsumptionSettings();
    const facts = [...many(5, "p1", 90), ...many(5, "p2", 10, { state: "failed" })];
    const result = read(facts);
    expect(result.highProjects).toEqual([{ key: "p1", label: "Nome p1", tokens: 450, calls: 5, withoutTotal: 0, share: 90, budgeted: false }]);
    expect(result.recommendations.map(({ code }) => code)).toEqual(["project_without_budget", "failures", "unpriced"]);
    const budgeted = read(facts, { view: { ...settings, stage: "budget", budget: { ...settings.budget, rules: [rule] }, budgets: [status(950, { state: "blocked" })] } });
    expect(budgeted.recommendations.map(({ code }) => code)).toEqual(["budget_blocked", "failures", "unpriced"]);
    expect(read(many(5, "p1", 90)).highProjects).toEqual([]);
    expect(read(many(2, "p1", 90, { state: "failed", model: null })).recommendations).toEqual([]);
  });
});

describe("banco e API", () => {
  let temp: string;
  let path: string;
  let db: SqliteControlRoomStore;
  let server: ReturnType<typeof createControlRoomApi>;
  let root: string;
  const rule: BudgetRule = { scope: "global", target: null, period: "daily", limit: 100 };
  const spend = (callId: string, total: number) => {
    const at = new Date().toISOString();
    db.consumption.record([callConsumption({ callId, origin: "cli_run", model: "m1", startedAt: at, finishedAt: at }, { provider: "codex", status: "success", durationMs: 1, usage: { input: total, output: 0, cacheRead: 0, total } })]);
  };
  const activate = () => { for (const stage of ["history", "budget"] as const) activateConsumption(path, stage, ["codex", "claude"]); };
  const events = () => db.consumptionPlan().events.map(({ kind, used, enforced }) => [kind, used, enforced]).sort();

  beforeEach(async () => {
    temp = await mkdtemp(join(await realpath(tmpdir()), "eleazar-custos-"));
    path = join(temp, "control-room.sqlite");
    db = new SqliteControlRoomStore(path);
    server = createControlRoomApi({ service: createLocalControlRoomService(db) });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    root = `http://127.0.0.1:${(server.address() as { port: number }).port}/api/control-room/consumption`;
  });
  afterEach(async () => {
    await new Promise<void>((resolve) => { server.close(() => resolve()); server.closeAllConnections(); });
    db.close();
    await rm(temp, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });
  const post = (route: string, body: object) => fetch(`${root}/${route}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });

  it("guarda alertas, bloqueios e recusas uma vez por período, sem mudar a decisão", () => {
    db.saveBudgetSettings({ alerts: [70, 85], blockPercent: 90, rules: [rule] });
    spend("a", 75);
    expect(events()).toEqual([]);
    activate();
    spend("b", 1);
    spend("c", 1);
    expect(events()).toEqual([["warning", 76, true]]);
    expect(db.budgetRefusal({ provider: "codex", projectId: null })).toBeNull();
    spend("d", 20);
    const refused = db.budgetRefusal({ provider: "codex", projectId: null });
    expect(refused).toMatch("Nada foi enviado");
    expect(db.budgetRefusal({ provider: "codex", projectId: null })).toBe(refused);
    expect(events()).toEqual([["blocked", 97, true], ["refused", 97, true], ["warning", 76, true]]);
    db.close();
    db = new SqliteControlRoomStore(path);
    expect(events()).toHaveLength(3);
  });

  it("salva preços e cobranças e mostra os custos sem alterar os registros", async () => {
    spend("a", million);
    activate();
    const stored = db.consumption.list();
    const today = new Date();
    const past = new Date(today.getTime() - 86_400_000).toISOString();
    expect((await post("prices", { price: price({ effectiveFrom: past }) })).status).toBe(201);
    expect((await post("prices", { price: price({ effectiveFrom: past }) })).status).toBe(409);
    const day = `${today.getFullYear()}-${String(today.getMonth() + 1).padStart(2, "0")}-${String(today.getDate()).padStart(2, "0")}`;
    const saved = await (await post("charges", { charge: { provider: "codex", billing: "credits", amount: 7.5, currency: "BRL", chargedOn: day } })).json() as { charge: Charge };

    const response = await fetch(`${root}/center?period=7d`);
    const { insights } = await response.json() as ConsumptionCenter;
    expect(insights).toMatchObject({ costs: { total: { priced: 1, amounts: [{ billing: "subscription", currency: "USD", amount: 2 }] } }, charges: { totals: [{ billing: "credits", currency: "BRL", amount: 7.5 }] },
      prices: [{ effectiveFrom: past }], budgets: { stage: "budget", items: [] } });
    expect(db.consumption.list()).toEqual(stored);

    expect((await post("charges", { remove: saved.charge.id })).status).toBe(200);
    expect((await post("charges", { remove: saved.charge.id })).status).toBe(404);
  });

  it("recusa corpos inválidos e a leitura não cria tabelas", async () => {
    expect(db.consumptionPlan()).toMatchObject({ prices: [], charges: [], events: [], activity: [] });
    for (const [route, body] of [["prices", {}], ["prices", { price: price(), x: 1 }], ["prices", { price: price({ currency: "x" }) }], ["charges", { charge: {} }], ["charges", { remove: "1" }]] as const) {
      expect((await post(route, body)).status, JSON.stringify(body)).toBe(400);
    }
    expect((await fetch(`${root}/prices`)).ok).toBe(false);
    expect((await fetch(`${root}/center`)).status).toBe(200);
    expect(db.consumptionPlan().prices).toEqual([]);
  });
});
