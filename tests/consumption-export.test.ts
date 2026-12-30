import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import Database from "better-sqlite3";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { checkCenter } from "../scripts/consumption-center-check.js";
import { configureConsumptionCenter, formulaName, seedConsumptionCenter } from "../scripts/consumption-center-data.js";
import { createControlRoomApi } from "../src/control-room/local-api.js";
import { createLocalControlRoomService } from "../src/control-room/local-service.js";
import { maxCenterGroups, type CenterFilter, type ConsumptionFact } from "../src/core/consumption-center-types.js";
import { consumptionCenter } from "../src/core/consumption-center.js";
import { consumptionCsv, consumptionExport, consumptionJson, csvColumns, csvText, type ConsumptionExport } from "../src/core/consumption-export.js";
import { consumptionTokens } from "../src/core/consumption.js";
import { SqliteControlRoomStore } from "../src/persistence/sqlite-control-room-store.js";

const now = new Date(2026, 11, 30, 15);
const fact = (usage: object | null, extra: Partial<ConsumptionFact> = {}): ConsumptionFact => ({
  at: new Date(2026, 11, 30, 9).toISOString(), projectId: "p1", areaId: null, provider: "codex", model: "m1", agentId: null, purpose: null, origin: "task", taskId: null, executionId: null,
  automationId: null, coordinationId: null, coverage: usage ? "reported" : "unavailable", tokens: consumptionTokens(usage), state: "completed", durationMs: null, channel: "agent", taskCompleted: null, ...extra
});
const storeOf = (facts: ConsumptionFact[], name = "Projeto") => ({
  readConsumptionFacts: ({ since, until }: { since: string | null; until: string | null }) => ({ reading: "unified", facts: facts.filter(({ at }) => (since === null || at! >= since) && (until === null || at! < until)) }),
  consumptionNames: () => new Map(), getProject: () => ({ name }), getArea: () => null, getAgentProfile: () => null
}) as unknown as Parameters<typeof consumptionExport>[0];

/** Reads the quoted cells back, as a spreadsheet would. */
function cells(line: string): string[] {
  return [...line.matchAll(/(?:^|;)(?:"((?:[^"]|"")*)"|([^;"]*))/g)].map(([, quoted, plain]) => quoted === undefined ? plain! : quoted.replaceAll('""', '"'));
}
function rows(csv: string): Array<Record<string, string>> {
  const [header, ...lines] = csv.replace(/^\ufeff/, "").trimEnd().split("\r\n");
  const names = cells(header!);
  return lines.map((line) => Object.fromEntries(cells(line).map((value, index) => [names[index]!, value])));
}

describe("CSV", () => {
  it("neutraliza fórmulas no início e depois de separadores", () => {
    for (const [value, safe] of [["=1+1", "'=1+1"], ["+55", "'+55"], ["-2", "'-2"], ["@SUM(A1)", "'@SUM(A1)"], ["  =1", "'  =1"], ["\t=1", "' =1"], ["\r\n@x", "' @x"], ["＝1", "'＝1"], ["\u200b=1", "'\u200b=1"],
      ["a;=1", "a;'=1"], ["a, -1", "a,' -1"], ['a"=1', `a""'=1`], ["feat-1 = ok", "feat-1 = ok"], ["Relatório", "Relatório"], ["", ""]]) {
      expect(csvText(value!), JSON.stringify(value)).toBe(`"${safe}"`);
    }
    expect(csvText('x"y\nz')).toBe('"x""y z"');
  });

  it("mantém o desconhecido vazio, o zero como zero e uma linha por grupo", () => {
    const csv = consumptionCsv(consumptionExport(storeOf([fact({ input: 0, output: 5 })], '=cmd|"x"!A1'), { period: "today", model: "m1" }, now));
    expect(csv.startsWith('\ufeff"groupBy";"key"')).toBe(true);
    expect(csv.endsWith("\r\n")).toBe(true);
    const [row, ...others] = rows(csv);
    expect(others).toEqual([]);
    expect(Object.keys(row!)).toEqual(csvColumns);
    expect(row).toMatchObject({ groupBy: "projectId", key: "p1", label: `'=cmd|"x"!A1`, reading: "unified", period: "today", filters: "model=m1", calls: "1", withoutTotal: "1", total: "",
      totalReported: "0", input: "0", inputReported: "1", output: "5", previousCalls: "0", previousTotal: "" });
  });

  it("deixa o período anterior vazio quando ele não existe e só o cabeçalho sem registros", () => {
    expect(rows(consumptionCsv(consumptionExport(storeOf([fact({ total: 1 })]), { period: "all" }, now)))[0]).toMatchObject({ since: "", until: "", total: "1", previousCalls: "" });
    expect(rows(consumptionCsv(consumptionExport(storeOf([]), {}, now)))).toEqual([]);
  });
});

describe("JSON e grupos", () => {
  it("lista todos os grupos na mesma ordem da página, sem linha de restante", () => {
    const store = storeOf(Array.from({ length: maxCenterGroups + 25 }, (_, index) => fact({ total: index + 1 }, { executionId: `e${index}` })));
    const filter: CenterFilter = { period: "today", groupBy: "executionId" };
    const [center, data] = [consumptionCenter(store, filter, now), consumptionExport(store, filter, now)];
    expect(data.groups).toHaveLength(maxCenterGroups + 25);
    expect(data.groups.slice(0, maxCenterGroups)).toEqual(center.group.items);
    expect(data.groups.reduce((sum, { figures }) => sum + figures.tokens.total.total!, 0)).toBe(center.totals.tokens.total.total);
    expect(rows(consumptionCsv(data))).toHaveLength(maxCenterGroups + 25);
  });

  it("tem campos e ordem estáveis, com os filtros em uso", () => {
    const store = storeOf([fact({ total: 1 }), fact({ total: 2 }, { provider: "claude" })]);
    const text = consumptionJson(consumptionExport(store, { model: "m1", provider: "claude", period: "today" }, now));
    const data = JSON.parse(text) as ConsumptionExport;
    expect(Object.keys(data)).toEqual(["format", "formatVersion", "exportedAt", "reading", "period", "range", "previousRange", "filters", "groupBy", "totals", "previous", "timeline", "groups"]);
    expect(data).toMatchObject({ format: "eleazar.consumption", formatVersion: 1, exportedAt: now.toISOString(), totals: { calls: 1, tokens: { total: { total: 2 }, input: { total: null, reported: 0 } } } });
    expect(JSON.stringify(data.filters)).toBe('{"provider":"claude","model":"m1"}');
    expect(consumptionJson(consumptionExport(store, { period: "today", provider: "claude", model: "m1" }, now))).toBe(text);
  });
});

describe("banco sintético e API", () => {
  let temp: string;
  let db: Database.Database;
  let store: SqliteControlRoomStore;
  beforeEach(async () => {
    temp = await mkdtemp(join(await realpath(tmpdir()), "eleazar-exportacao-"));
    const path = join(temp, "control-room.sqlite");
    store = new SqliteControlRoomStore(path);
    db = new Database(path);
  });
  afterEach(async () => {
    db.close();
    store.close();
    await rm(temp, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });

  it("confere com o SQL em vários filtros e percebe uma diferença", () => {
    seedConsumptionCenter(db, { calls: 3_000, days: 120 }, now);
    configureConsumptionCenter(store, now);
    const filters: CenterFilter[] = [{}, { period: "all", groupBy: "executionId" }, { period: "month", provider: "codex", groupBy: "taskId" }, { period: "90d", projectId: "~", groupBy: "coordinationId" },
      { period: "custom", from: "2026-11-01", to: "2026-11-10", groupBy: "automationId" }, { period: "all", model: "nenhum" }];
    for (const filter of filters) {
      expect(checkCenter(db, filter, consumptionCenter(store, filter, now), consumptionExport(store, filter, now)), JSON.stringify(filter)).toEqual([]);
    }
    const [center, exported] = [consumptionCenter(store, {}, now), consumptionExport(store, {}, now)];
    expect(center.totals.calls).toBeGreaterThan(100);
    center.totals.tokens.total.total! += 1;
    exported.groups.pop();
    expect(checkCenter(db, {}, center, exported)).toEqual(expect.arrayContaining(["totals", "export.groups"]));
  });

  it("responde o arquivo pela API, com os mesmos filtros, e recusa os inválidos", async () => {
    seedConsumptionCenter(db, { calls: 700, days: 10 }, new Date());
    configureConsumptionCenter(store, new Date());
    const server = createControlRoomApi({ service: createLocalControlRoomService(store) });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    try {
      const root = `http://127.0.0.1:${(server.address() as { port: number }).port}/api/control-room/consumption/export`;
      const csv = await fetch(`${root}?format=csv&period=all`);
      expect(csv.status).toBe(200);
      expect(Object.fromEntries(["content-type", "content-disposition", "cache-control", "x-content-type-options"].map((name) => [name, csv.headers.get(name)]))).toEqual({
        "content-type": "text/csv; charset=utf-8", "content-disposition": 'attachment; filename="eleazar-consumo.csv"', "cache-control": "no-store", "x-content-type-options": "nosniff" });
      const bytes = Buffer.from(await csv.arrayBuffer());
      expect([...bytes.subarray(0, 3)]).toEqual([0xef, 0xbb, 0xbf]);
      const lines = rows(bytes.toString("utf8"));
      expect(lines.length).toBeGreaterThan(maxCenterGroups);
      expect(lines.find(({ key }) => key === "projeto-000000")?.label).toBe(`'${formulaName}`);

      const data = await (await fetch(`${root}?format=json&period=all&provider=claude&groupBy=taskId`)).json() as ConsumptionExport;
      expect(data).toMatchObject({ filters: { provider: "claude" }, groupBy: "taskId", range: null, previous: null });
      expect(data.groups.reduce((sum, { figures }) => sum + figures.calls, 0)).toBe(data.totals.calls);
      for (const query of ["", "format=xlsx", "format=csv&format=json", "format=csv&x=1", "format=csv&period=ontem"]) expect((await fetch(`${root}?${query}`)).status, query).toBe(400);
      expect((await fetch(root.replace("/export", "/center?format=csv"))).status).toBe(400);
    } finally { await new Promise<void>((resolve) => { server.close(() => resolve()); server.closeAllConnections(); }); }
  });
});
