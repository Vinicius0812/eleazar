/**
 * Benchmark of the import of the consumption history, with synthetic data in a temporary database: the readings before
 * and after it, each of its steps, and the readings of the product in each stage of the activation. It never opens the operator's database nor calls a provider.
 *
 *   npm run benchmark:consumption-history -- [--small] [--iterations 10] [--json]
 */
import { mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import { parseArgs } from "node:util";

import Database from "better-sqlite3";

import { consumptionTotals } from "../src/core/consumption.js";
import { budgetPeriodBounds } from "../src/core/consumption-budget.js";
import { usageHistory } from "../src/core/usage-history.js";
import { activateConsumption, deactivateConsumption, importConsumptionHistory, planSnapshot, readConsumptionDatabase, reconcileSnapshot } from "../src/persistence/consumption-history.js";
import { SqliteControlRoomStore } from "../src/persistence/sqlite-control-room-store.js";
import { fullDataset, seedControlRoom, smallDataset } from "./benchmark-data.js";
import { seedConversations } from "./consumption-history-data.js";

const { values } = parseArgs({ options: { small: { type: "boolean", default: false }, iterations: { type: "string", default: "10" }, json: { type: "boolean", default: false } } });
const iterations = Number(values.iterations);
if (!Number.isInteger(iterations) || iterations < 1) throw new Error("--iterations deve ser um número inteiro positivo.");
const known = ["codex", "claude", "antigravity"];
const round = (value: number) => Math.round(value * 100) / 100;
const directory = mkdtempSync(join(tmpdir(), "eleazar-benchmark-consumo-"));
const path = join(directory, "control-room.sqlite");

function median(run: () => unknown): number {
  run();
  const times = Array.from({ length: iterations }, () => { const begin = performance.now(); run(); return performance.now() - begin; }).sort((a, b) => a - b);
  return round(times[Math.floor(times.length / 2)]!);
}
async function once<T>(run: () => T | Promise<T>): Promise<{ ms: number; result: T }> {
  const begin = performance.now();
  const result = await run();
  return { ms: round(performance.now() - begin), result };
}
/** The product still uses the first two; the last one is what a later stage would read. */
function readings() {
  const store = new SqliteControlRoomStore(path);
  try {
    return { historyMs: median(() => usageHistory(store, { period: "all" })), budgetMs: median(() => store.tokensFinishedSince("2000-01-01T00:00:00.000Z")),
      registryMs: median(() => consumptionTotals(store.consumption.list())), registryCalls: store.consumption.list().length };
  } finally { store.close(); }
}
/**
 * The readings of the product, with the same data in the three stages. `history` and `budget` are the totals the screens
 * and the router ask for; the others only exist, or only do something, after the activation.
 */
function productReadings() {
  const store = new SqliteControlRoomStore(path);
  const project = store.listProjects()[0]?.id;
  const today = budgetPeriodBounds("daily", new Date()).since;
  try {
    return { historyAllMs: median(() => usageHistory(store, { period: "all" })), history7dMs: median(() => usageHistory(store, { period: "7d" })),
      historyProjectMs: median(() => usageHistory(store, { period: "all", ...(project ? { projectId: project } : {}) })), budgetTodayMs: median(() => store.tokensFinishedSince(today)),
      cardsMs: median(() => store.localUsage() ?? store.tokensByProvider(today, "9999")), budgetViewMs: median(() => store.consumptionView()),
      sendCheckMs: median(() => store.budgetRefusal({ provider: "codex", projectId: project ?? null })) };
  } finally { store.close(); }
}
const size = () => round(statSync(path).size / 1_048_576);

try {
  new SqliteControlRoomStore(path).close();
  const db = new Database(path);
  try {
    seedControlRoom(db, values.small ? smallDataset : fullDataset);
    seedConversations(db, values.small ? { answers: 200, coordinations: 20 } : { answers: 5_000, coordinations: 500 });
  } finally { db.close(); }

  const before = { ...readings(), databaseMb: size() };
  const dryRun = await once(() => planSnapshot(readConsumptionDatabase(path)).insert);
  const backup = async () => "benchmark";
  const first = await once(() => importConsumptionHistory(path, { backup }));
  const repeated = await once(() => importConsumptionHistory(path, { backup }));
  const reconciled = await once(() => reconcileSnapshot(readConsumptionDatabase(path), known).ok);
  const after = { ...readings(), databaseMb: size() };

  // Same limits in every stage, high enough to never block: only the cost of checking them is measured.
  const settings = new SqliteControlRoomStore(path);
  try {
    settings.saveBudgetSettings({ alerts: [70, 85], blockPercent: 90, rules: [
      { scope: "global", target: null, period: "monthly", limit: Number.MAX_SAFE_INTEGER }, { scope: "provider", target: "codex", period: "weekly", limit: Number.MAX_SAFE_INTEGER }] });
  } finally { settings.close(); }
  const legacy = productReadings();
  const activateHistory = await once(() => activateConsumption(path, "history", known));
  const history = productReadings();
  const activateBudget = await once(() => activateConsumption(path, "budget", known));
  const budget = productReadings();
  const rollback = await once(() => deactivateConsumption(path));
  const stages = { legacy, history, budget };
  const report = {
    formatVersion: 1, ok: first.result.inserted === dryRun.result && repeated.result.status === "unchanged" && reconciled.result &&
      activateHistory.result.changed && activateBudget.result.changed && rollback.result.stage === "legacy", dataset: values.small ? "small" : "full", iterations,
    environment: { node: process.version, platform: `${process.platform} ${process.arch}` }, imported: first.result.inserted, before, after, stages,
    steps: { dryRunMs: dryRun.ms, importMs: first.ms, repeatedImportMs: repeated.ms, reconcileMs: reconciled.ms, activateHistoryMs: activateHistory.ms, activateBudgetMs: activateBudget.ms, rollbackMs: rollback.ms }
  };
  if (values.json) console.log(JSON.stringify(report, null, 2));
  else {
    console.log(`${report.imported} chamadas importadas. Verificação: ${report.ok ? "OK" : "FALHOU"}`);
    console.table({ antes: before, depois: after });
    console.table(stages);
    console.table(report.steps);
  }
  if (!report.ok) process.exitCode = 1;
} finally { rmSync(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); }
