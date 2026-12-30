import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { createControlRoomApi } from "../src/control-room/local-api.js";
import { createLocalControlRoomService } from "../src/control-room/local-service.js";
import { maxCenterGroups, type ConsumptionCenter, type ConsumptionCenterStore, type ConsumptionFact } from "../src/core/consumption-center-types.js";
import { centerRanges, consumptionCenter } from "../src/core/consumption-center.js";
import { callConsumption, consumptionTokens } from "../src/core/consumption.js";
import { activateConsumption } from "../src/persistence/consumption-history.js";
import { SqliteControlRoomStore } from "../src/persistence/sqlite-control-room-store.js";

const iso = (...date: [number, number, number, number?, number?]) => new Date(...date).toISOString();
/** Wednesday, in the local calendar. */
const now = new Date(2026, 11, 30, 15);

const fact = (at: string | null, usage: object | null, extra: Partial<ConsumptionFact> = {}): ConsumptionFact => ({
  at, projectId: "p1", areaId: null, provider: "codex", model: "m1", agentId: null, purpose: null, origin: "task", taskId: null, executionId: null, automationId: null, coordinationId: null,
  coverage: usage ? "reported" : "unavailable", tokens: consumptionTokens(usage), state: "completed", durationMs: null, channel: "agent", taskCompleted: null, ...extra
});
function storeOf(facts: ConsumptionFact[]) {
  const read = vi.fn(({ since, until }: Parameters<ConsumptionCenterStore["readConsumptionFacts"]>[0]) => ({ reading: "unified" as const,
    facts: facts.filter(({ at }) => (since === null || (at !== null && at >= since)) && (until === null || (at !== null && at < until))) }));
  const store = { readConsumptionFacts: read, consumptionNames: (_: string, ids: readonly string[]) => new Map(ids.filter((id) => id !== "removida").map((id) => [id, `Nome ${id}`])),
    getProject: (id: string) => ({ name: `Projeto ${id}` }), getArea: () => null, getAgentProfile: (id: string) => ({ name: `Agente ${id}` }) } as unknown as Parameters<typeof consumptionCenter>[0];
  return { store, read };
}

describe("períodos", () => {
  it("corta o período anterior no mesmo ponto do atual", () => {
    const until = new Date(now.getTime() + 1);
    const before = (month: number, day: number) => new Date(2026, month, day, 15, 0, 0, 1).toISOString();
    expect(centerRanges({ period: "today" }, now)).toEqual({ range: { since: iso(2026, 11, 30), until: until.toISOString() }, previous: { since: iso(2026, 11, 29), until: before(11, 29) } });
    expect(centerRanges({ period: "week" }, now)).toMatchObject({ range: { since: iso(2026, 11, 28) }, previous: { since: iso(2026, 11, 21), until: before(11, 23) } });
    expect(centerRanges({ period: "month" }, now)).toMatchObject({ range: { since: iso(2026, 11, 1) }, previous: { since: iso(2026, 10, 1), until: before(10, 30) } });
    expect(centerRanges({}, now)).toMatchObject({ range: { since: iso(2026, 11, 24) }, previous: { since: iso(2026, 11, 17), until: before(11, 23) } });
    expect(centerRanges({ period: "all" }, now)).toBeNull();
  });

  it("não passa do fim de um mês anterior mais curto", () => {
    expect(centerRanges({ period: "month" }, new Date(2026, 2, 30, 12))!.previous).toEqual({ since: iso(2026, 1, 1), until: iso(2026, 2, 1) });
  });

  it("inclui os dois dias do período personalizado e recusa datas inválidas", () => {
    expect(centerRanges({ period: "custom", from: "2026-12-01", to: "2026-12-05" }, now)).toEqual({
      range: { since: iso(2026, 11, 1), until: iso(2026, 11, 6) }, previous: { since: iso(2026, 10, 26), until: iso(2026, 11, 1) } });
    for (const [from, to] of [["2026-02-30", "2026-03-01"], ["2026-12-05", "2026-12-01"], ["2027-01-05", "2027-01-06"], ["1/1/2026", "2026-01-02"], ["2001-01-01", "2026-01-01"]]) {
      expect(() => centerRanges({ period: "custom", from: from!, to: to! }, now)).toThrow();
    }
    expect(() => centerRanges({ period: "custom" }, now)).toThrow();
    expect(() => centerRanges({ period: "7d", from: "2026-12-01" }, now)).toThrow();
  });
});

describe("leitura da central", () => {
  it("soma cada campo só com ele mesmo e mantém o desconhecido separado do zero", () => {
    const { store } = storeOf([
      fact(iso(2026, 11, 30, 9), { total: 100, input: 60, output: 40, thinking: 30, cacheRead: 0 }),
      fact(iso(2026, 11, 30, 10), { input: 5 }), fact(iso(2026, 11, 30, 11), null),
      fact(iso(2026, 11, 30, 12), null, { coverage: "not_started" }), fact(iso(2026, 11, 30, 13), null, { coverage: "pending" })
    ]);
    expect(consumptionCenter(store, { period: "today" }, now).totals).toEqual({ calls: 5, notStarted: 1, pending: 1, withoutTotal: 3, tokens: {
      total: { total: 100, reported: 1 }, input: { total: 65, reported: 2 }, output: { total: 40, reported: 1 }, thinking: { total: 30, reported: 1 },
      cacheRead: { total: 0, reported: 1 }, cacheWrite: { total: null, reported: 0 } } });
  });

  it("separa dia, semana e mês do período e lê o banco uma vez", () => {
    const facts = [fact(iso(2026, 11, 30, 9), { total: 1 }), fact(iso(2026, 11, 28, 9), { total: 10 }), fact(iso(2026, 11, 2, 9), { total: 100 }), fact(iso(2026, 10, 20, 9), { total: 1_000 })];
    const { store, read } = storeOf(facts);
    const center = consumptionCenter(store, { period: "today" }, now);
    expect(center.totals.tokens.total.total).toBe(1);
    expect(Object.values(center.calendar).map(({ figures }) => figures.tokens.total.total)).toEqual([1, 11, 111]);
    expect(read).toHaveBeenCalledTimes(1);

    const past = consumptionCenter(store, { period: "custom", from: "2026-11-20", to: "2026-11-20" }, now);
    expect(past.totals.tokens.total.total).toBe(1_000);
    expect(past.calendar.monthly.figures.tokens.total.total).toBe(111);
    expect(read).toHaveBeenCalledTimes(3);
    expect(read.mock.calls[1]![0].until).toBe(iso(2026, 10, 21));
  });

  it("alinha os intervalos com o período anterior e a soma deles é o total", () => {
    const { store } = storeOf([fact(iso(2026, 11, 24), { total: 1 }), fact(iso(2026, 11, 30, 14), { total: 2 }), fact(iso(2026, 11, 17), { total: 4 }), fact(iso(2026, 11, 23, 16), { total: 8 })]);
    const { timeline, previous } = consumptionCenter(store, {}, now);
    expect(timeline.unit).toBe("day");
    expect(timeline.buckets.map(({ figures }) => figures.tokens.total.total)).toEqual([1, null, null, null, null, null, 2]);
    expect(timeline.buckets.map((bucket) => bucket.previous?.tokens.total.total)).toEqual([4, null, null, null, null, null, null]);
    expect(previous?.tokens.total.total).toBe(4);
    const shape = (period: "today" | "90d") => {
      const { unit, buckets } = consumptionCenter(store, { period }, now).timeline;
      return [unit, buckets.length];
    };
    expect(shape("today")).toEqual(["hour", 16]);
    expect(shape("90d")).toEqual(["week", 13]);
  });

  it("todo o registro começa na primeira chamada, não compara e conta as que não têm data", () => {
    const { store } = storeOf([fact(iso(2025, 0, 10), { total: 1 }), fact(null, { total: 2 }), fact(iso(2026, 11, 30, 9), { total: 4 })]);
    const center = consumptionCenter(store, { period: "all" }, now);
    expect(center).toMatchObject({ range: null, previous: null, totals: { calls: 3 }, timeline: { unit: "month", undated: 1 } });
    expect(center.timeline.buckets).toHaveLength(24);
    expect(center.timeline.buckets[0]).toMatchObject({ since: iso(2025, 0, 10), previous: null });
    expect(consumptionCenter(storeOf([]).store, { period: "all" }, now).totals.calls).toBe(0);
  });

  it("combina os filtros e oferece em cada um o que os outros permitem", () => {
    const today = iso(2026, 11, 30, 9);
    const { store } = storeOf([
      fact(today, { total: 1 }, { agentId: "a1", taskId: "t1" }), fact(today, { total: 2 }, { provider: "claude", model: "m2" }), fact(today, { total: 4 }, { projectId: null, provider: "claude", model: null })
    ]);
    const center = consumptionCenter(store, { period: "today", provider: "claude", projectId: "p1", groupBy: "agentId" }, now);
    expect(center.totals.tokens.total.total).toBe(2);
    expect(center.options.provider.items.map(({ value }) => value).sort()).toEqual(["claude", "codex"]);
    expect(center.options.projectId.items).toEqual(expect.arrayContaining([{ value: "p1", label: "Projeto p1" }, { value: "~", label: null }]));
    expect(center.options.model.items.map(({ value }) => value)).toEqual(["m2"]);
    expect(consumptionCenter(store, { period: "today", projectId: "~" }, now).totals.tokens.total.total).toBe(4);
    const byAgent = consumptionCenter(store, { period: "today", groupBy: "agentId" }, now).group;
    expect(byAgent.items.map(({ key, label }) => [key, label])).toEqual([["~", null], ["a1", "Agente a1"]]);
    // A removed task keeps its consumption, without a name.
    const removed = storeOf([fact(today, { total: 1 }, { taskId: "removida" })]).store;
    expect(consumptionCenter(removed, { period: "today", groupBy: "taskId" }, now).group.items[0]).toMatchObject({ key: "removida", label: null });
  });

  it("limita os grupos sem perder nada da soma", () => {
    const { store } = storeOf(Array.from({ length: maxCenterGroups + 3 }, (_, index) => fact(iso(2026, 11, 30, 9), { total: index + 1 }, { executionId: `e${index}` })));
    const { group, totals } = consumptionCenter(store, { period: "today", groupBy: "executionId" }, now);
    expect(group).toMatchObject({ count: maxCenterGroups + 3, rest: { calls: 3, tokens: { total: { total: 6 } } } });
    expect(group.items).toHaveLength(maxCenterGroups);
    expect(group.items.reduce((sum, item) => sum + item.figures.tokens.total.total!, 6)).toBe(totals.tokens.total.total);
  });
});

describe("banco e API", () => {
  const at = "2026-12-29T10:00:00.000Z";
  const later = "2026-12-29T10:05:00.000Z";
  let temp: string;
  let path: string;
  let db: SqliteControlRoomStore;
  let server: ReturnType<typeof createControlRoomApi>;
  let root: string;
  let projectId: string;
  let taskId: string;

  beforeEach(async () => {
    temp = await mkdtemp(join(await realpath(tmpdir()), "eleazar-central-"));
    path = join(temp, "control-room.sqlite");
    db = new SqliteControlRoomStore(path);
    const service = createLocalControlRoomService(db);
    await mkdir(join(temp, "projeto"));
    projectId = service.registerProject({ name: "Projeto", path: join(temp, "projeto"), isolation: "direct" }).id;
    taskId = service.createTask({ projectId, title: "Título", prompt: "PROMPT_PRIVADO", kind: "research" }).id;
    const execution = { taskId, startedAt: at, finishedAt: later, summary: "ok" };
    db.createExecution({ ...execution, id: "e1", leaseId: "e1", provider: "codex", status: "completed", usage: { input: 10, output: 5, cacheWrite: 4, total: 19 } });
    db.createExecution({ ...execution, id: "e2", leaseId: "e2", provider: "claude", status: "failed" });
    const conversationId = randomUUID();
    db.createConversation({ id: conversationId, title: "Conversa", space: "code", projectId, createdAt: at, updatedAt: at });
    db.saveConversationMessage({ id: "m1", conversationId, role: "assistant", mode: "chat", kind: "text", content: "RESPOSTA_PRIVADA", proposals: [], status: "done", error: null,
      createdAt: at, updatedAt: later, provider: "claude", model: "haiku", usage: { total: 3 } });
    db.consumption.record([callConsumption({ callId: "c1", origin: "cli_run", model: null, startedAt: at, finishedAt: later }, { provider: "codex", status: "success", durationMs: 1 })]);
    server = createControlRoomApi({ service });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    root = `http://127.0.0.1:${(server.address() as { port: number }).port}/api/control-room/consumption/center`;
  });
  afterEach(async () => {
    await new Promise<void>((resolve) => { server.close(() => resolve()); server.closeAllConnections(); });
    db.close();
    await rm(temp, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });
  const read = async (query: string) => {
    const response = await fetch(`${root}?${query}`);
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("no-store");
    const text = await response.text();
    expect(text).not.toMatch(/PRIVAD/);
    return JSON.parse(text) as ConsumptionCenter;
  };
  const totals = ({ group }: ConsumptionCenter) => group.items.map(({ key, figures }) => [key, figures.calls, figures.tokens.total.total]);

  it("antes da ativação lê só os registros originais", async () => {
    const center = await read("period=all&groupBy=purpose");
    expect(center).toMatchObject({ reading: "legacy", totals: { calls: 2, withoutTotal: 1, tokens: { total: { total: 19 }, cacheWrite: { total: null } } } });
    expect(totals(center)).toEqual([["research", 2, 19]]);
    expect((await read(`period=all&groupBy=taskId&executionId=e1`)).group.items).toMatchObject([{ key: taskId, label: "Título" }]);
  });

  it("depois da ativação lê o registro unificado, sem contar duas vezes nem alterar o banco", async () => {
    activateConsumption(path, "history", ["codex", "claude"]);
    const stored = db.consumption.list();
    const center = await read("period=all&groupBy=origin");
    expect(center).toMatchObject({ reading: "unified", totals: { calls: 4, withoutTotal: 2, tokens: { total: { total: 22 }, cacheWrite: { total: 4, reported: 1 } } } });
    expect(totals(center)).toEqual([["task", 2, 19], ["chat", 1, 3], ["cli", 1, null]]);
    expect(totals(await read("period=all&groupBy=purpose"))).toEqual([["research", 2, 19], ["conversation", 1, 3], ["~", 1, null]]);
    expect(totals(await read(`period=all&groupBy=executionId&taskId=${taskId}`))).toEqual([["e1", 1, 19], ["e2", 1, null]]);
    expect(totals(await read("period=all&groupBy=projectId&projectId=~"))).toEqual([["~", 1, null]]);
    expect((await read("period=custom&from=2026-12-28&to=2026-12-30")).totals.calls).toBe(4);
    expect(db.consumption.list()).toEqual(stored);
  });

  it("recusa filtros desconhecidos, repetidos ou inválidos e não aceita escrita", async () => {
    for (const query of ["x=1", "period=ontem", "period=all&period=all", "provider=", "groupBy=prompt", "period=custom", "from=2026-12-01", `model=${"a".repeat(301)}`]) {
      expect((await fetch(`${root}?${query}`)).status, query).toBe(400);
    }
    expect((await fetch(root, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" })).ok).toBe(false);
  });
});
