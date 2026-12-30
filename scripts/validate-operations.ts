/** An isolated run from legacy executions to restart. No path or provider input is accepted. */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseArgs } from "node:util";
import Database from "better-sqlite3";
import { startedCallConsumption } from "../src/core/consumption.js";
import { activateConsumption, compareSnapshot, planSnapshot, readConsumptionSnapshot, reconcileSnapshot } from "../src/persistence/consumption-history.js";
import { SqliteControlRoomStore } from "../src/persistence/sqlite-control-room-store.js";
import { seedRouting, syntheticHost, syntheticHypothesis, syntheticModel, syntheticScope } from "./routing-synthetic.js";

const { values } = parseArgs({ options: { json: { type: "boolean" } } });
const providers = ["codex", "claude", "antigravity"];
const now = new Date();
const executions = 400;
const models = 2;
const checks: string[] = [];
const directory = mkdtempSync(join(tmpdir(), "eleazar-operacoes-"));
try {
  const path = join(directory, "synthetic.sqlite");
  const host = new SqliteControlRoomStore(path);
  const pending = startedCallConsumption({ origin: "cli_run", callId: "synthetic", model: null, startedAt: now.toISOString() }, "codex");
  try {
    const db = new Database(path);
    try {
      seedRouting(db, { executions, models }, now);
      const plan = planSnapshot(readConsumptionSnapshot(db));
      assert.equal(plan.insert, executions);
      assert.equal(host.consumption.importHistory(plan.changes).inserted, executions);
      assert.equal(host.consumption.importHistory(plan.changes).unchanged, executions);
      const snapshot = readConsumptionSnapshot(db);
      assert.equal(snapshot.stored.length, executions);
      assert(reconcileSnapshot(snapshot, providers).ok);
      const readings = compareSnapshot(snapshot, providers, now);
      assert(readings.history.every((row) => row.old.calls === row.new.calls && row.old.tokens === row.new.tokens));
      assert(readings.budget.every((row) => row.old === row.new));
      checks.push("import-replay", "reconciliation", "reading-parity");
      activateConsumption(path, "history", providers, now);
      activateConsumption(path, "budget", providers, now);
      const { executor, asked } = syntheticHost(host, models);
      const first = await executor.simulateRouting(syntheticScope, syntheticHypothesis, now);
      assert(first.baseline.selected && first.baseline.participants.some((p) => p.samples > 0));
      assert.deepEqual(await executor.simulateRouting(syntheticScope, syntheticHypothesis, now), first);
      assert(Object.values(asked).every((count) => count === 0));
      checks.push("ranking", "no-provider");

      const call = { origin: "task" as const, provider: "codex", projectId: syntheticScope.projectId, model: syntheticModel("codex", 0) };
      const limit = (tokens: number) => host.saveBudgetSettings({ alerts: [70, 85], blockPercent: 100,
        rules: [{ scope: "global", target: null, period: "monthly", limit: tokens }] });
      limit(1_000_000_000);
      const probe = host.reserveBudget(call);
      const { used, pending: active } = host.consumptionView().budgets[0]!;
      const estimate = active?.estimatedTokens;
      assert(estimate && estimate > 0 && probe.release);
      probe.release();
      limit(used + estimate);
      assert(host.previewBudget([call, call]).refusal);
      const [left, right] = await Promise.all([0, 1].map(async () => host.reserveBudget(call)));
      assert(left?.release && right?.refusal);
      assert.equal(host.consumptionView().budgets[0]?.pending?.calls, 1);
      left.release();
      left.release();
      assert.equal(host.consumptionView().budgets[0]?.pending, undefined);
      assert.equal(host.previewBudget([call]).refusal, null);
      checks.push("aggregated-limit", "concurrent-reservation", "idempotent-release");

      // Simulate losing the host after the start was recorded, before settlement or release.
      assert(host.reserveBudget(call).release);
      host.consumption.record([pending, pending]);
      assert.equal(host.consumption.get(pending.id)?.state, "running");
    } finally { db.close(); }
  } finally { host.close(); }

  const reopened = new SqliteControlRoomStore(path);
  try {
    assert.equal(reopened.consumptionView().budgets[0]?.pending, undefined);
    assert.equal(reopened.consumption.interruptOpenCalls(now.toISOString()), 1);
    assert.equal(reopened.consumption.interruptOpenCalls(now.toISOString()), 0);
    const before = reopened.consumptionView().budgets[0]!;
    assert(reopened.addConsumptionUsage(pending.id, { total: 9 }));
    assert(!reopened.addConsumptionUsage(pending.id, { total: 9 }));
    reopened.consumption.record([pending]);
    const after = reopened.consumptionView().budgets[0]!;
    assert.equal(after.used, before.used + 9);
    assert.equal(after.withoutTotal, before.withoutTotal - 1);
    assert.equal(reopened.consumption.get(pending.id)?.state, "interrupted");
    const db = new Database(path, { readonly: true });
    try {
      const snapshot = readConsumptionSnapshot(db);
      assert.equal(snapshot.stored.length, executions + 1);
      assert(reconcileSnapshot(snapshot, providers).ok);
      assert.equal(db.pragma("integrity_check", { simple: true }), "ok");
      assert.deepEqual(db.pragma("foreign_key_check"), []);
    } finally { db.close(); }
    checks.push("restart", "interruption", "late-usage-once", "reconciliation-after-recovery", "sqlite-integrity");
  } finally { reopened.close(); }
} finally { rmSync(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); }
if (values.json) console.log(JSON.stringify({ formatVersion: 1, ok: true, executions, checks }));
else console.log(`${checks.length} verificações aprovadas com ${executions} execuções sintéticas.\n${checks.join("\n")}`);
