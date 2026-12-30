/** Repeated admission on the same SQLite connection, with and without reuse of the previous reading. */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseArgs } from "node:util";
import Database from "better-sqlite3";
import { SqliteConsumptionStore } from "../src/persistence/sqlite-consumption-store.js";
import { SqliteControlRoomStore } from "../src/persistence/sqlite-control-room-store.js";
import { configureConsumptionCenter, seedConsumptionCenter, pricedModel } from "./consumption-center-data.js";

const { values } = parseArgs({ options: {
  calls: { type: "string", default: "10000,100000" }, iterations: { type: "string", default: "10" }, json: { type: "boolean" }
} });
const positive = (text: string, max: number) => {
  const n = Number(text);
  assert(Number.isSafeInteger(n) && n >= 1 && n <= max, `Informe um inteiro de 1 a ${max}.`);
  return n;
};
const iterations = positive(values.iterations, 1000);
const rounds = values.calls.split(",").map((part) => positive(part, 1_000_000));
const turn = { ...pricedModel, projectId: "projeto-000000", origin: "task" as const };
const forecast = { ...turn, origin: "coordination_text" as const, model: "sem-historico" };

function measure(calls: number) {
  const dir = mkdtempSync(join(tmpdir(), "eleazar-budget-"));
  try {
    const path = join(dir, "budget.sqlite");
    const host = new SqliteControlRoomStore(path);
    try {
      let scans = 0;
      const db = new Database(path, { verbose: (sql) => {
        if (typeof sql === "string" && sql.includes("FROM consumption_records")) scans++;
      } });
      try {
        const now = new Date();
        seedConsumptionCenter(db, { calls, days: 28 }, now);
        configureConsumptionCenter(host, now);
        host.consumption.saveSettings({ ...host.consumption.settings(), stage: "budget" });
        const shared = new SqliteConsumptionStore(db);
        const cycle = (store: SqliteConsumptionStore) => {
          const hold = store.admit([turn], true);
          try {
            const view = store.view();
            const other = store.admit([forecast], false);
            assert(hold.release && other.refusal && view.budgets[0]?.pending?.calls === 1);
            return { view, refusal: other.refusal };
          } finally { hold.release?.(); }
        };
        const reference = cycle(shared);
        // A read transaction deliberately bypasses every memo. It reproduces the original five queries.
        const uncached = db.transaction(() => cycle(shared));
        const samples = { uncached: [] as number[], fresh: [] as number[], reused: [] as number[] };
        const queries = { uncached: 0, fresh: 0, reused: 0 };
        for (let i = 0; i < iterations; i++) {
          const order = ["uncached", "fresh", "reused"] as const;
          for (const mode of i % 2 ? [...order].reverse() : order) {
            const store = mode === "fresh" ? new SqliteConsumptionStore(db) : shared;
            const start = performance.now();
            scans = 0;
            const result = mode === "uncached" ? uncached() : cycle(store);
            samples[mode].push(performance.now() - start);
            queries[mode] += scans;
            assert.deepEqual(result, reference);
          }
        }
        const median = (xs: number[]) => {
          xs.sort((a, b) => a - b);
          return Number(((xs[Math.floor((xs.length - 1) / 2)]! + xs[Math.floor(xs.length / 2)]!) / 2).toFixed(3));
        };
        assert(queries.uncached > queries.fresh && queries.fresh > queries.reused && queries.reused === 0);
        return { calls, uncachedMs: median(samples.uncached), freshMs: median(samples.fresh), reusedMs: median(samples.reused),
          uncachedQueries: queries.uncached, freshQueries: queries.fresh, reusedQueries: queries.reused, parity: true };
      } finally { db.close(); }
    } finally { host.close(); }
  } finally { rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); }
}
const results = rounds.map(measure);
if (values.json) console.log(JSON.stringify({ formatVersion: 1, node: process.version, platform: process.platform, iterations, results }));
else console.table(results);
