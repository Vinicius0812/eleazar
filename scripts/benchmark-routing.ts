/**
 * Benchmark of the routing simulator with synthetic executions, in a temporary database. It also checks that the result
 * is deterministic, follows the real ranking and leaves no trace. It never opens the operator's database nor calls a provider.
 *
 *   npm run benchmark:routing -- [--executions 1000,10000] [--models 5] [--iterations 10] [--json]
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import { isDeepStrictEqual, parseArgs } from "node:util";

import Database from "better-sqlite3";

import { defaultRoutingSettings } from "../src/core/routing-intelligence-types.js";
import { SqliteControlRoomStore } from "../src/persistence/sqlite-control-room-store.js";
import { seedRouting, syntheticHost, syntheticHypothesis, syntheticScope } from "./routing-synthetic.js";

const { values } = parseArgs({ options: { executions: { type: "string", default: "1000,10000" }, models: { type: "string", default: "5" }, iterations: { type: "string", default: "10" },
  json: { type: "boolean", default: false } } });
function positive(text: string, name: string, max: number): number {
  const value = Number(text);
  if (!Number.isInteger(value) || value < 1 || value > max) throw new Error(`--${name} deve usar números inteiros entre 1 e ${max}.`);
  return value;
}
const sizes = values.executions.split(",").map((item) => positive(item, "executions", 1_000_000));
const models = positive(values.models, "models", 50);
const iterations = positive(values.iterations, "iterations", 1_000);
const hypotheses = {
  "sem mudanças": { prompt: "", settings: null, providers: [] },
  "pesos": { prompt: "", settings: { ...defaultRoutingSettings, strategy: "economy" as const }, providers: [] },
  "indisponível, cota e reserva": syntheticHypothesis
};

async function measure(executions: number) {
  const directory = mkdtempSync(join(tmpdir(), "eleazar-benchmark-roteamento-"));
  try {
    const now = new Date();
    const path = join(directory, "control-room.sqlite");
    const store = new SqliteControlRoomStore(path);
    const db = new Database(path);
    try {
      seedRouting(db, { executions, models }, now);
      const { executor, asked } = syntheticHost(store, models);
      // It changes when any other connection writes to the file.
      const version = () => db.pragma("data_version", { simple: true });
      const before = version();
      const scenarios = [];
      for (const [name, input] of Object.entries(hypotheses)) {
        const run = () => executor.simulateRouting(syntheticScope, input, now);
        const first = await run();
        const times: number[] = [];
        let deterministic = isDeepStrictEqual(first, await executor.simulateRouting(syntheticScope, { ...input, providers: [...input.providers].reverse() }, now));
        for (let turn = 0; turn < iterations; turn += 1) {
          const begin = performance.now();
          const next = await run();
          times.push(performance.now() - begin);
          deterministic &&= isDeepStrictEqual(first, next);
        }
        times.sort((left, right) => left - right);
        scenarios.push({ name, participants: first.simulated.participants.length, medianMs: Math.round(times[Math.floor(times.length / 2)]! * 100) / 100, deterministic, baseline: first.baseline });
      }
      const silent = version() === before && Object.values(asked).every((count) => count === 0);
      const { baseline } = scenarios[0]!;
      const samples = db.prepare(`SELECT e.provider, e.model, COUNT(*) AS samples FROM executions e JOIN tasks t ON t.id = e.task_id WHERE t.kind = ? AND e.started_at >= ?
        GROUP BY e.provider, e.model`).all(syntheticScope.kind, baseline.since) as Array<{ provider: string; model: string; samples: number }>;
      const sql = samples.length === baseline.participants.length && samples.every((row) =>
        baseline.participants.some(({ provider, model, samples: count }) => provider === row.provider && model === row.model && count === row.samples));
      // The preview of the panel asks the synthetic adapters, so it only runs after the count above.
      const preview = await executor.previewRouting(syntheticScope);
      const order = ({ participants }: typeof preview) => participants.map(({ provider, model, score }) => [provider, model, score]);
      return { executions, silent, sql, sameAsReal: isDeepStrictEqual(preview.selected, baseline.selected) && isDeepStrictEqual(order(preview), order(baseline)),
        scenarios: scenarios.map(({ baseline: _baseline, ...item }) => item) };
    } finally { db.close(); store.close(); }
  } finally { rmSync(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); }
}

const results = [];
for (const size of sizes) results.push(await measure(size));
const ok = results.every(({ silent, sql, sameAsReal, scenarios }) => silent && sql && sameAsReal && scenarios.every(({ deterministic }) => deterministic));
if (values.json) console.log(JSON.stringify({ formatVersion: 1, ok, models, iterations, environment: { node: process.version, platform: `${process.platform} ${process.arch}` }, results }, null, 2));
else {
  const answer = (value: boolean) => value ? "sim" : "NÃO";
  for (const { executions, silent, sql, sameAsReal, scenarios } of results) {
    console.log(`\n${executions} execuções, ${models} modelos por provedor`);
    console.table(Object.fromEntries(scenarios.map(({ name, participants, medianMs, deterministic }) => [name, { participantes: participants, medianaMs: medianMs, determinístico: answer(deterministic) }])));
    console.log(`Sem gravação nem provedor: ${answer(silent)}. Amostras iguais ao SQL: ${answer(sql)}. Igual ao ranking do painel: ${answer(sameAsReal)}.`);
  }
  console.log(`Resultado: ${ok ? "OK" : "FALHOU"}`);
}
if (!ok) process.exitCode = 1;
