import { describe, expect, it } from "vitest";

import type { AutomationRun } from "../src/core/automations.js";
import type { ConversationMessage } from "../src/core/conversations.js";
import type { CoordinationSubtask } from "../src/core/coordination-types.js";
import type { UsageExecutionRow, UsageRunRow } from "../src/core/usage-history-types.js";
import {
  automationConsumption, callConsumption, consumptionTokens, consumptionTotals, coordinationRunConsumption, executionConsumption, mergeConsumption,
  messageConsumption, planningConsumption, type ConsumptionCall, type ConsumptionRecord, type ConsumptionTokenField
} from "../src/index.js";

const start = "2026-12-29T10:00:00.000Z";
const end = "2026-12-29T10:00:05.000Z";
const later = "2026-12-29T11:00:00.000Z";
const alpha = { provider: "claude" as const, model: "a" };
const beta = { provider: "codex" as const, model: "b" };

const execution = (extra: Partial<UsageExecutionRow> = {}): UsageExecutionRow => ({ id: "e1", title: "TITULO_PRIVADO", projectId: "p1", areaId: null, coordinated: false,
  provider: "codex", model: "m1", status: "completed", interrupted: false, startedAt: start, finishedAt: end, updatedAt: later, usage: { input: 10, output: 5, thinking: 3, total: 15 }, ...extra });
const automationRun = (extra: Partial<AutomationRun> = {}): AutomationRun => ({ id: "r1", automationId: "a1", trigger: "schedule", scheduledAt: start, missedCount: 0, status: "completed",
  reasonCode: null, reason: null, taskId: "t1", executionId: "e1", provider: "codex", model: "m1", usage: { input: 10, output: 5, thinking: 3, total: 15 }, quota: null,
  createdAt: start, finishedAt: later, ...extra });
const message = (extra: Partial<ConversationMessage> = {}): ConversationMessage => ({ id: "m1", conversationId: "c1", role: "assistant", mode: "chat", kind: "text", content: "RESPOSTA_PRIVADA",
  proposals: [], status: "done", error: null, createdAt: start, updatedAt: end, provider: "claude", model: "a", usage: { total: 40 }, ...extra });
const subtask = (id: string, extra: Partial<CoordinationSubtask> = {}): CoordinationSubtask => ({ id, title: id, objective: "OBJETIVO_PRIVADO", scope: "Texto", criteria: [], dependsOn: [], participant: alpha, ...extra });
const runRow = (run: Partial<UsageRunRow["run"]>): UsageRunRow => ({ coordinationId: "k1", conversationId: "c1", projectId: "p1", areaId: null,
  run: { id: "run1", plan: { coordinator: alpha, subtasks: [] }, finishedAt: later, report: null, results: [], ...run } });
const field = (records: readonly ConsumptionRecord[], name: ConsumptionTokenField) => consumptionTotals(records).tokens.find((item) => item.field === name)!;

describe("tokens", () => {
  it("keeps unknown apart from zero and refuses invalid counts", () => {
    expect(consumptionTokens({ total: 0, input: -1, output: 1.5, thinking: "3", cacheRead: Number.NaN, cacheWrite: 7 }))
      .toEqual({ total: 0, input: null, output: null, thinking: null, cacheRead: null, cacheWrite: 7 });
    for (const value of [undefined, null, "x", 3, []]) expect(Object.values(consumptionTokens(value)).every((item) => item === null)).toBe(true);
  });

  it("never calculates a missing total from fields that may overlap", () => {
    const partial = executionConsumption(execution({ usage: { input: 10, output: 5 } }));
    expect(partial).toMatchObject({ coverage: "reported", tokens: { total: null, input: 10, output: 5 } });
    expect(consumptionTotals([partial])).toMatchObject({ calls: 1, withoutTotal: 1 });
    expect(field([partial], "total")).toEqual({ field: "total", total: null, reported: 0 });
  });
});

describe("tasks and automations", () => {
  it("records an attempt without carrying its private text", () => {
    const item = executionConsumption(execution());
    expect(item).toMatchObject({ id: "execution:e1", origin: "task", source: "primary", channel: "agent", provider: "codex", model: "m1", projectId: "p1", at: start, durationMs: 5_000, coverage: "reported" });
    expect(JSON.stringify(item)).not.toContain("PRIVADO");
  });

  it("counts a retry as another call", () => {
    const records = [executionConsumption(execution({ status: "failed", usage: null })), executionConsumption(execution({ id: "e2" }))];
    expect(consumptionTotals(records)).toMatchObject({ calls: 2, withoutTotal: 1 });
    expect(field(records, "total")).toEqual({ field: "total", total: 15, reported: 1 });
  });

  it("tells failures, interruptions, queued work and refusals apart", () => {
    const of = (extra: Partial<UsageExecutionRow>) => executionConsumption(execution({ usage: null, ...extra }));
    expect(of({ status: "failed" })).toMatchObject({ state: "failed", coverage: "unavailable", durationMs: 5_000 });
    expect(of({ status: "failed", interrupted: true })).toMatchObject({ state: "interrupted", coverage: "unavailable", durationMs: null });
    expect(of({ status: "running", finishedAt: null })).toMatchObject({ coverage: "pending", durationMs: null });
    expect(of({ status: "cancelled", startedAt: null })).toMatchObject({ coverage: "not_started" });
    expect(executionConsumption(execution({ status: "failed" }))).toMatchObject({ state: "failed", coverage: "reported" });
  });

  it("counts an automation once, whatever the order and the repetition", () => {
    const primary = executionConsumption(execution());
    const mirror = automationConsumption(automationRun(), "p1")!;
    const merged = mergeConsumption([primary, mirror]);
    expect(merged).toHaveLength(1);
    expect(merged[0]).toMatchObject({ origin: "automation", source: "primary", durationMs: 5_000, links: { automationId: "a1", automationRunId: "r1", taskId: "t1", executionId: "e1" } });
    expect(mergeConsumption([mirror, primary, mirror, primary])).toEqual(merged);
    expect(mergeConsumption(merged)).toEqual(merged);
    expect(field([mirror, primary, mirror], "total").total).toBe(15);
  });

  it("recovers from the automation what a deleted task no longer has", () => {
    const [item] = mergeConsumption([automationConsumption(automationRun(), "p1")!]);
    expect(item).toMatchObject({ id: "execution:e1", source: "mirror", tokens: { total: 15 }, at: later, durationMs: null });
  });

  it("ignores runs that never had an execution and marks a refusal before sending", () => {
    expect(automationConsumption(automationRun({ status: "skipped", executionId: null, usage: null }), "p1")).toBeNull();
    const refused = [executionConsumption(execution({ status: "failed", usage: null })), automationConsumption(automationRun({ status: "skipped", reasonCode: "quota", usage: null }), "p1")!];
    expect(mergeConsumption(refused)[0]).toMatchObject({ state: "failed", coverage: "not_started" });
    expect(consumptionTotals(refused).withoutTotal).toBe(0);
  });

  it("prefers the later reading and never mixes the figures of two readings", () => {
    const early = executionConsumption(execution({ status: "running", finishedAt: null, usage: { input: 99, cacheRead: 4 } }));
    const [item] = mergeConsumption([early, executionConsumption(execution({ usage: { total: 15 } }))]);
    expect(item).toMatchObject({ state: "completed", tokens: { total: 15, input: null, cacheRead: null } });
  });
});

describe("coordination", () => {
  it("separates planning, text, review and consolidation, and reads a write only from its execution", () => {
    const row = runRow({
      plan: { coordinator: alpha, subtasks: [subtask("s1"), subtask("s2", { participant: beta, reviewer: alpha, write: { areaId: "area1", paths: ["."], editPolicy: "scope" } })] },
      results: [
        { subtaskId: "s1", status: "done", startedAt: start, finishedAt: end, usage: { total: 1 } },
        { subtaskId: "s2", status: "done", startedAt: start, finishedAt: end, write: { areaId: "area1", taskId: "t9", executionId: "e9", steps: [], files: [], conflicts: [] },
          review: { reviewer: alpha, status: "failed", startedAt: start, finishedAt: end, usage: { total: 2 } } }
      ],
      consolidation: { participant: alpha, status: "done", startedAt: start, finishedAt: end, usage: { total: 4 } }
    });
    const records = [
      planningConsumption({ coordinationId: "k1", conversationId: "c1", projectId: "p1", areaId: null, turn: { participant: alpha, status: "done", startedAt: start, finishedAt: end, usage: { total: 8 } } }),
      ...coordinationRunConsumption(row),
      executionConsumption(execution({ id: "e9", coordinated: true, areaId: "area1", usage: { total: 16 } }))
    ];
    const merged = mergeConsumption(records);
    expect(merged.map(({ id, origin }) => [id, origin])).toEqual([
      ["planning:k1", "coordination_planning"], ["text:run1:s1", "coordination_text"], ["execution:e9", "coordination_write"],
      ["review:run1:s2", "coordination_review"], ["consolidation:run1", "coordination_consolidation"]
    ]);
    expect(merged[2]).toMatchObject({ source: "primary", areaId: "area1", links: { coordinationRunId: "run1", subtaskId: "s2", taskId: "t9" } });
    expect(field(records, "total")).toEqual({ field: "total", total: 31, reported: 5 });
  });

  it("does not record what was never sent and keeps odd subtask ids apart", () => {
    const row = runRow({ plan: { coordinator: alpha, subtasks: [subtask("a"), subtask("a:b"), subtask("blocked")] }, results: [
      { subtaskId: "a", status: "done", startedAt: start, finishedAt: end }, { subtaskId: "a:b", status: "cancelled", startedAt: start, finishedAt: end },
      { subtaskId: "blocked", status: "blocked", startedAt: null, finishedAt: end }
    ] });
    expect(coordinationRunConsumption(row).map(({ id, coverage }) => [id, coverage])).toEqual([["text:run1:a", "unavailable"], ["text:run1:a%3Ab", "unavailable"]]);
  });

  it("keeps a consolidation older than its own record as unknown, not zero", () => {
    const report = { source: "model" as const, error: null };
    expect(coordinationRunConsumption(runRow({ report }))).toEqual([expect.objectContaining({ id: "consolidation:run1", state: "completed", coverage: "unavailable", startedAt: null, at: later,
      tokens: { total: null, input: null, output: null, thinking: null, cacheRead: null, cacheWrite: null } })]);
  });
});

describe("chat and groups", () => {
  const project = { projectId: "p1" };

  it("records each answer with its scope", () => {
    expect(messageConsumption(message(), { projectId: "p1", areaId: "area1" })).toMatchObject({ id: "message:m1", origin: "chat", areaId: "area1", durationMs: 5_000, tokens: { total: 40 } });
    expect(messageConsumption(message({ role: "user" }), project)).toBeNull();
    expect(messageConsumption(message({ status: "streaming" }), project)).toMatchObject({ state: "running", finishedAt: null });
  });

  it("does not take a later click on a proposal for the end of the call", () => {
    expect(messageConsumption(message({ mode: "coordinator", kind: "proposals", updatedAt: later }), project)).toMatchObject({ origin: "chat_coordinator", finishedAt: null, durationMs: null });
  });

  it("separates the agent's account from the API and leaves demonstrations out", () => {
    const { usage: _usage, ...unmeasured } = message();
    const group = (provider: string) => messageConsumption({ ...unmeasured, mode: "general", provider }, { projectId: null });
    expect(group("claude-cli")).toMatchObject({ origin: "group_chat", provider: "claude", channel: "agent", coverage: "unavailable" });
    expect(group("codex-api")).toMatchObject({ origin: "group_chat", provider: "codex", channel: "api" });
    expect(group("claude-demo")).toBeNull();
  });

  it("accepts an old answer without provider, model or usage", () => {
    const { usage: _usage, provider: _provider, model: _model, ...old } = message();
    expect(messageConsumption(old, { projectId: null })).toMatchObject({ provider: null, model: null, coverage: "unavailable" });
  });
});

describe("calls without a record today", () => {
  const call: ConsumptionCall = { callId: "u1", origin: "commit_suggestion", model: "a", startedAt: start, finishedAt: end };

  it("uses the id of the attempt, so sending the record twice counts once", () => {
    const item = callConsumption(call, { provider: "claude", status: "success", durationMs: 4_000, usage: { total: 9 } });
    expect(item).toMatchObject({ id: "call:u1", state: "completed", durationMs: 4_000, projectId: null });
    expect(field([item, item], "total")).toEqual({ field: "total", total: 9, reported: 1 });
  });

  it("keeps the usage of a failure and tells a refusal from a call without figures", () => {
    const failed = { provider: "claude", status: "error" as const, durationMs: 0 };
    expect(callConsumption(call, { ...failed, usage: { total: 9 } })).toMatchObject({ state: "failed", coverage: "reported" });
    expect(callConsumption(call, failed)).toMatchObject({ coverage: "unavailable" });
    expect(callConsumption({ ...call, sent: false }, failed)).toMatchObject({ coverage: "not_started" });
    expect(callConsumption({ ...call, cancelled: true }, failed)).toMatchObject({ state: "cancelled" });
  });
});

it("gives no total for an empty history", () => {
  expect(consumptionTotals([])).toMatchObject({ calls: 0, withoutTotal: 0 });
  expect(field([], "total")).toEqual({ field: "total", total: null, reported: 0 });
});
