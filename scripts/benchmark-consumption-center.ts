/**
 * Benchmark of the consumption center and of its export with large synthetic volumes, in a temporary database. Every
 * scenario is also recalculated with SQL. It never opens the operator's database nor calls a provider.
 *
 *   npm run benchmark:consumption-center -- [--calls 10000,100000] [--days 365] [--iterations 5] [--json]
 */
import { mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import { parseArgs } from "node:util";

import Database from "better-sqlite3";

import type { CenterFilter } from "../src/core/consumption-center-types.js";
import { consumptionCenter } from "../src/core/consumption-center.js";
import { consumptionCsv, consumptionExport, consumptionJson } from "../src/core/consumption-export.js";
import { SqliteControlRoomStore } from "../src/persistence/sqlite-control-room-store.js";
import { checkCenter } from "./consumption-center-check.js";
import { configureConsumptionCenter, seedConsumptionCenter } from "./consumption-center-data.js";

const { values } = parseArgs({ options: { calls: { type: "string", default: "10000,100000" }, days: { type: "string", default: "365" }, iterations: { type: "string", default: "5" },
  json: { type: "boolean", default: false } } });
function positive(text: string, name: string, max: number): number {
  const value = Number(text);
  if (!Number.isInteger(value) || value < 1 || value > max) throw new Error(`--${name} deve usar números inteiros entre 1 e ${max}.`);
  return value;
}
const sizes = values.calls.split(",").map((item) => positive(item, "calls", 1_000_000));
const days = positive(values.days, "days", 3_650);
const iterations = positive(values.iterations, "iterations", 1_000);

const round = (value: number) => Math.round(value * 100) / 100;
function median(run: () => unknown): number {
  run();
  const times = Array.from({ length: iterations }, () => { const begin = performance.now(); run(); return performance.now() - begin; }).sort((a, b) => a - b);
  return round(times[Math.floor(times.length / 2)]!);
}
const scenarios: Record<string, CenterFilter> = {
  "7 dias": {}, "30 dias por tarefa": { period: "30d", groupBy: "taskId" }, "90 dias, um provedor": { period: "90d", provider: "claude", groupBy: "model" },
  "tudo por projeto": { period: "all" }, "tudo por execução": { period: "all", groupBy: "executionId" }, "tudo, sem projeto": { period: "all", projectId: "~", groupBy: "coordinationId" }
};

function measure(calls: number) {
  const directory = mkdtempSync(join(tmpdir(), "eleazar-benchmark-central-"));
  const path = join(directory, "control-room.sqlite");
  try {
    const now = new Date();
    new SqliteControlRoomStore(path).close();
    const db = new Database(path);
    try {
      seedConsumptionCenter(db, { calls, days }, now);
      const store = new SqliteControlRoomStore(path);
      try {
        configureConsumptionCenter(store, now);
        const results = Object.entries(scenarios).map(([name, filter]) => {
          const center = consumptionCenter(store, filter, now);
          const exported = consumptionExport(store, filter, now);
          const [csv, text] = [consumptionCsv(exported), consumptionJson(exported)];
          return { name, calls: center.totals.calls, groups: exported.groups.length, centerMs: median(() => JSON.stringify(consumptionCenter(store, filter, now))),
            csvMs: median(() => consumptionCsv(consumptionExport(store, filter, now))), jsonMs: median(() => consumptionJson(consumptionExport(store, filter, now))),
            csvKb: round(Buffer.byteLength(csv) / 1_024), jsonKb: round(Buffer.byteLength(text) / 1_024), mismatches: checkCenter(db, filter, center, exported) };
        });
        return { calls, databaseMb: round(statSync(path).size / 1_048_576), scenarios: results };
      } finally { store.close(); }
    } finally { db.close(); }
  } finally { rmSync(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); }
}

const results = sizes.map(measure);
const ok = results.every(({ scenarios: items }) => items.every(({ mismatches }) => mismatches.length === 0));
const report = { formatVersion: 1, ok, days, iterations, environment: { node: process.version, platform: `${process.platform} ${process.arch}` }, results };
if (values.json) console.log(JSON.stringify(report, null, 2));
else {
  for (const { calls, databaseMb, scenarios: items } of results) {
    console.log(`\n${calls} chamadas em ${days} dias, banco de ${databaseMb} MiB`);
    console.table(Object.fromEntries(items.map(({ name, mismatches, ...item }) => [name, { ...item, diferenças: mismatches.join(", ") || "nenhuma" }])));
  }
  console.log(`Indicadores conferidos com SQL: ${ok ? "OK" : "FALHOU"}`);
}
if (!ok) process.exitCode = 1;
