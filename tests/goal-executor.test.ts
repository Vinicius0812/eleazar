import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import Database from "better-sqlite3";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { GoalExecutor } from "../src/control-room/goal-executor.js";
import { LocalGoalPlanService } from "../src/control-room/goal-plans.js";
import { LocalGoalService } from "../src/control-room/goals.js";
import { ControlRoomService } from "../src/core/control-room-service.js";
import type { LocalProject } from "../src/core/control-room.js";
import { NotStartedError } from "../src/core/errors.js";
import type { GoalPlanView, GoalStepDefinition } from "../src/core/goal-plan-types.js";
import type { GoalDispatchResult, GoalStepDispatcher, GoalStepTurn, GoalVerifier } from "../src/core/goal-run-types.js";
import type { GoalCriterionCheck } from "../src/core/goal-types.js";
import { currentSchemaVersion } from "../src/persistence/control-room-migrations.js";
import { SqliteControlRoomStore } from "../src/persistence/sqlite-control-room-store.js";

const start = new Date("2026-01-10T12:00:00.000Z");
const status = (statusCode: number) => expect.objectContaining({ statusCode });
const provider = "sample-agent";

let home: string;
let path: string;
let store: SqliteControlRoomStore;
let goals: LocalGoalService;
let plans: LocalGoalPlanService;
let executor: GoalExecutor;
let project: LocalProject;
let now: Date;
let prepare: ReturnType<typeof vi.fn<GoalStepDispatcher["prepare"]>>;
let send: ReturnType<typeof vi.fn<GoalStepDispatcher["send"]>>;
let verifyStep: ReturnType<typeof vi.fn<GoalVerifier["verifyStep"]>>;
let verifyGoal: ReturnType<typeof vi.fn<GoalVerifier["verifyGoal"]>>;

const answer = (change: Partial<Extract<GoalDispatchResult, { sent: true }>> = {}): GoalDispatchResult =>
  ({ sent: true, ok: true, tokens: 100, durationMs: 1_000, model: "small", executionId: null, failure: null, ...change });
const review = (accepted = true): GoalCriterionCheck => ({ criterionId: "ok", kind: "operator_review", accepted, definitionVersion: 1, checkedAt: now.toISOString() });

function connect(): void {
  const service = new ControlRoomService(store);
  const options = { store: store.goals, service, providers: () => [provider], now: () => now };
  goals = new LocalGoalService(options);
  plans = new LocalGoalPlanService({ ...options, goals });
  executor = new GoalExecutor({ goals: store.goals, runs: store.goalRuns, check: (goal, record, steps) => { plans.assertRunnable(goal, record, steps); },
    dispatcher: { prepare, send }, verifier: { verifyStep, verifyGoal }, now: () => now, onError: (error) => { throw error; } });
}

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), "eleazar-execucao-"));
  path = join(home, "dados", "control-room.sqlite");
  await mkdir(join(home, "um"));
  now = start;
  prepare = vi.fn<GoalStepDispatcher["prepare"]>(async () => ({ provider, model: null }));
  send = vi.fn<GoalStepDispatcher["send"]>(async () => answer());
  verifyStep = vi.fn<GoalVerifier["verifyStep"]>(async () => ({ goal: [review()], step: [] }));
  verifyGoal = vi.fn<GoalVerifier["verifyGoal"]>(async () => [review()]);
  store = new SqliteControlRoomStore(path);
  connect();
  project = new ControlRoomService(store).registerProject({ name: "Um", directories: [{ path: join(home, "um") }] });
});
afterEach(async () => {
  store.close();
  await rm(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

const step = (id: string, change: Partial<GoalStepDefinition> = {}): GoalStepDefinition => ({
  id, title: `Etapa ${id}`, description: "Descrição", instructions: `Ler ${id}`, projectId: project.id, areaIds: [], dependsOn: [], goalCriterionIds: ["ok"], criteria: [],
  suggested: null, estimates: { tokens: null, durationMinutes: null }, limits: { maxTokens: 1_000, maxDurationMinutes: 60, maxAttempts: 2 },
  permissions: { create: false, edit: false, targets: [] }, priority: "normal", ...change
});
const chain = () => [step("b", { dependsOn: ["a"], priority: "critical" }), step("a")];
function planned(steps = chain()): GoalPlanView {
  const draft = goals.create({ title: "Meta", objective: "Objetivo", projectId: project.id, areaIds: [], priority: "normal",
    criteria: [{ id: "ok", description: "Revisão", kind: "operator_review" }],
    limits: { deadline: "2026-01-11T12:00:00.000Z", maxTokens: 10_000, maxAttempts: 10, maxStepsWithoutProgress: 3 },
    allowedProviders: [provider], routingStrategy: "balanced", autonomyProfile: "supervised" });
  const goal = plans.move(draft.id, "planning", { expectedRevision: draft.revision });
  return plans.save(goal.id, { expectedRevision: goal.revision, previousVersion: null, plan: { summary: "Resumo", steps } });
}
function approved(steps = chain()): string {
  const { goal } = planned(steps);
  plans.decide(goal.id, { expectedRevision: goal.revision, planVersion: 1, definitionVersion: 1, decision: "approved" });
  return goal.id;
}
const request = (goalId: string, change: object = {}) =>
  ({ requestId: randomUUID(), expectedRevision: goals.get(goalId).revision, planVersion: 1, definitionVersion: 1, confirmExternal: true, ...change });
async function run(goalId: string, change: object = {}): Promise<void> {
  executor.start(goalId, request(goalId, change));
  await executor.settled(goalId);
}
const states = (goalId: string) => store.goalRuns.listGoalStepAttempts(goalId).map(({ stepId, state }) => [stepId, state]);
const types = (goalId: string) => store.goalRuns.listGoalRunEvents(goalId).map(({ type }) => type);
function raw<T>(work: (connection: Database.Database) => T): T {
  const connection = new Database(path);
  try { return work(connection); } finally { connection.close(); }
}
/** Stays in flight until the run is interrupted, as a turn that honours the signal. */
const untilAborted = (result: GoalDispatchResult) => ({ signal }: GoalStepTurn) => new Promise<GoalDispatchResult>((resolve) => {
  signal.addEventListener("abort", () => { resolve(result); }, { once: true });
});

describe("execução supervisionada", () => {
  it("segue as dependências, grava antes de enviar e conclui pelas verificações", async () => {
    const id = approved();
    send.mockImplementation(async ({ attempt, step: current, timeoutMs }) => {
      // Another connection only sees what was already committed.
      expect(raw((connection) => connection.prepare("SELECT state FROM goal_step_attempts WHERE id = ?").pluck().get(attempt.id))).toBe("sending");
      expect(store.goals.listGoalReservations(id).filter(({ state }) => state === "open")).toMatchObject([{ id: attempt.id, estimatedTokens: 1_000 }]);
      expect(store.goals.getGoalPlan(id)!.plan.steps.find((item) => item.id === current.id)!.status).toBe("running");
      expect(timeoutMs).toBe(3_600_000);
      return answer();
    });
    await run(id);
    expect(send.mock.calls.map(([turn]) => turn.step.id)).toEqual(["a", "b"]);
    expect(goals.get(id)).toMatchObject({ status: "completed", usage: { tokens: 200, attempts: 2, stepsWithoutProgress: 0 } });
    expect(store.goalRuns.listGoalStepAttempts(id)[0]).toMatchObject({ stepId: "a", attempt: 1, state: "completed", provider, model: "small", tokens: 100, durationMs: 1_000,
      planVersion: 1, definitionVersion: 1, checks: { goal: [{ criterionId: "ok", accepted: true }] } });
    expect(types(id)).toEqual(["run_started", "step_sending", "step_answered", "step_completed", "step_sending", "step_answered", "step_completed", "run_ended"]);
    expect(store.goalRuns.listGoalRunEvents(id, 6).map(({ sequence }) => sequence)).toEqual([7, 8]);
    expect(raw((connection) => connection.pragma("foreign_key_check"))).toEqual([]);
  });

  it("não conclui pela resposta do agente quando o critério falha", async () => {
    const id = approved();
    verifyStep.mockResolvedValue({ goal: [review(false)], step: [] });
    await run(id);
    expect(send).toHaveBeenCalledOnce();
    expect(states(id)).toEqual([["a", "failed"]]);
    expect(goals.get(id)).toMatchObject({ status: "paused", statusReason: expect.stringContaining("critérios"), usage: { stepsWithoutProgress: 1 } });
    // Only another explicit start tries again.
    verifyStep.mockResolvedValue({ goal: [review()], step: [] });
    await run(id);
    expect(states(id)).toEqual([["a", "failed"], ["a", "completed"], ["b", "completed"]]);
    expect(goals.get(id).status).toBe("completed");
  });

  it("não conclui a meta sem todos os critérios dela", async () => {
    const id = approved([step("a")]);
    verifyGoal.mockResolvedValue([]);
    await run(id);
    expect(goals.get(id)).toMatchObject({ status: "paused", completion: null, statusReason: expect.stringContaining("ok (missing)") });
    expect(states(id)).toEqual([["a", "completed"]]);
  });

  it("uma verificação pendente é retomada sem novo envio", async () => {
    const id = approved([step("a")]);
    verifyStep.mockResolvedValueOnce({ goal: [], step: [] });
    await run(id);
    expect(states(id)).toEqual([["a", "verifying"]]);
    expect(plans.view(id).record!.plan.steps[0]!.status).toBe("blocked");
    await run(id);
    expect(send).toHaveBeenCalledOnce();
    expect(goals.get(id)).toMatchObject({ status: "completed", usage: { attempts: 1 } });
  });
});

describe("início", () => {
  it("recusa plano sem aprovação, versões antigas, escrita, paralelismo e falta de confirmação", () => {
    const waiting = planned([step("a")]).goal.id;
    expect(() => executor.start(waiting, request(waiting))).toThrow(status(409));
    const id = approved();
    for (const change of [{ expectedRevision: 1 }, { planVersion: 2 }, { definitionVersion: 2 }]) {
      expect(() => executor.start(id, request(id, change)), JSON.stringify(change)).toThrow(status(409));
    }
    for (const change of [{ confirmExternal: undefined }, { parallel: 2 }, { requestId: "x" }]) {
      expect(() => executor.start(id, request(id, change)), JSON.stringify(change)).toThrow(status(400));
    }
    const writer = approved([step("a"), step("b", { dependsOn: ["a"], permissions: { create: false, edit: true, targets: [{ areaId: null, directoryId: null, path: "docs" }] } })]);
    expect(() => executor.start(writer, request(writer))).toThrow("só aceita etapas de leitura");
    expect(goals.get(id).status).toBe("ready");
    expect(store.goalRuns.listGoalRuns(id)).toEqual([]);
    expect(prepare).not.toHaveBeenCalled();
  });

  it("repetir o pedido não envia de novo, nem depois de terminar, e outro início simultâneo é recusado", async () => {
    const id = approved([step("a")]);
    const other = approved([step("a")]);
    const body = request(id);
    const first = executor.start(id, body);
    expect(executor.start(id, body)).toMatchObject({ id: first.id, status: "running" });
    expect(() => executor.start(id, request(id))).toThrow(status(409));
    expect(() => executor.start(other, request(other))).toThrow("Já existe uma meta em execução");
    // A second connection is stopped by the stored run, not by the memory of the executor.
    const connection = new SqliteControlRoomStore(path);
    try {
      expect(() => connection.goalRuns.startGoalRun({ id: randomUUID(), goalId: id, expectedRevision: goals.get(id).revision, planVersion: 1, definitionVersion: 1, now }, () => undefined))
        .toThrow("já está em execução");
    } finally { connection.close(); }
    await executor.settled(id);
    expect(executor.start(id, body)).toMatchObject({ id: first.id, status: "completed" });
    expect(send).toHaveBeenCalledOnce();
    expect(() => executor.start(other, { ...request(other), requestId: body.requestId })).toThrow("outro início");
  });
});

describe("interrupções e falhas", () => {
  it("a pausa encerra o turno, registra o consumo e só reenvia com outro início", async () => {
    const id = approved([step("a")]);
    send.mockImplementationOnce(untilAborted(answer({ ok: false, tokens: 40 })));
    executor.start(id, request(id));
    await vi.waitFor(() => { expect(send).toHaveBeenCalledOnce(); });
    expect(executor.pause(id)).toBe(true);
    await executor.settled(id);
    expect(executor.pause(id)).toBe(false);
    expect(goals.get(id)).toMatchObject({ status: "paused", usage: { tokens: 40, attempts: 1, stepsWithoutProgress: 0 } });
    expect(states(id)).toEqual([["a", "interrupted"]]);
    expect(send).toHaveBeenCalledOnce();
    await run(id);
    // The ceiling of the step covers both attempts.
    expect(store.goalRuns.listGoalStepAttempts(id)[1]).toMatchObject({ attempt: 2, estimatedTokens: 960, state: "completed" });
    expect(goals.get(id)).toMatchObject({ status: "completed", usage: { tokens: 140, attempts: 2 } });
  });

  it("um reinício durante o envio pausa, mantém o teto comprometido e não reenvia", async () => {
    const id = approved([step("a")]);
    send.mockImplementationOnce(() => new Promise(() => undefined));
    executor.start(id, request(id));
    await vi.waitFor(() => { expect(send).toHaveBeenCalledOnce(); });
    store.close();
    store = new SqliteControlRoomStore(path);
    connect();
    expect(goals.get(id).status).toBe("running");
    expect(executor.recoverInterrupted()).toBe(1);
    expect(executor.recoverInterrupted()).toBe(0);
    expect(goals.get(id)).toMatchObject({ status: "paused", usage: { tokens: 0, tokensComplete: false, attempts: 1 } });
    expect(states(id)).toEqual([["a", "interrupted"]]);
    expect(store.goals.listGoalReservations(id)).toMatchObject([{ state: "settled", reportedTokens: null, estimatedTokens: 1_000 }]);
    // The unknown consumption may have used the whole ceiling, so not even another start sends it again.
    await run(id);
    expect(send).toHaveBeenCalledOnce();
    expect(goals.get(id)).toMatchObject({ status: "paused", statusReason: expect.stringContaining("esgotou") });
  });

  it("um cancelamento durante o envio não é desfeito e o consumo é registrado", async () => {
    const id = approved();
    send.mockImplementationOnce(async () => { goals.cancel(id, goals.get(id).revision); return answer(); });
    await run(id);
    expect(goals.get(id)).toMatchObject({ status: "cancelled", usage: { tokens: 100, attempts: 1 } });
    expect(store.goalRuns.listGoalRuns(id)).toMatchObject([{ status: "stopped" }]);
    expect(verifyStep).not.toHaveBeenCalled();
    expect(send).toHaveBeenCalledOnce();
  });

  it("confere políticas e limites de novo antes de cada etapa", async () => {
    const id = approved();
    send.mockImplementationOnce(async () => { store.saveAutonomy(project.id, { profile: "advanced", rules: { read: "deny" }, paths: [] }); return answer(); });
    await run(id);
    expect(states(id)).toEqual([["a", "completed"]]);
    expect(goals.get(id)).toMatchObject({ status: "paused", statusReason: expect.stringContaining("política") });
    expect(store.goals.listGoalReservations(id)).toHaveLength(1);
  });

  it("uma recusa provada antes do envio não custa nada, e um erro sem prova custa o teto", async () => {
    const id = approved([step("a")]);
    send.mockRejectedValueOnce(new NotStartedError("recusado"));
    await run(id);
    expect(states(id)).toEqual([["a", "not_sent"]]);
    expect(goals.get(id)).toMatchObject({ status: "paused", usage: { attempts: 0, tokensComplete: true } });
    send.mockRejectedValueOnce(new Error("C:\\segredo\\conta"));
    await run(id);
    expect(goals.get(id)).toMatchObject({ status: "paused", usage: { attempts: 1, tokensComplete: false, stepsWithoutProgress: 1 } });
    expect(JSON.stringify([goals.history(id), store.goalRuns.listGoalStepAttempts(id), store.goalRuns.listGoalRunEvents(id)])).not.toContain("segredo");
  });

  it("depois do prazo a meta expira sem enviar a etapa seguinte", async () => {
    const id = approved();
    send.mockImplementationOnce(async () => { now = new Date("2026-01-12T12:00:00.000Z"); return answer(); });
    await run(id);
    expect(send).toHaveBeenCalledOnce();
    expect(goals.get(id).status).toBe("expired");
    expect(store.goalRuns.listGoalRuns(id)).toMatchObject([{ status: "expired" }]);
  });

  it("replaneja preservando a etapa concluída", async () => {
    const id = approved();
    send.mockResolvedValueOnce(answer()).mockResolvedValueOnce(answer({ ok: false, failure: "Sem resposta." }));
    await run(id);
    expect(plans.view(id).record!.plan.steps.map(({ id: name, status: current }) => [name, current])).toEqual([["b", "failed"], ["a", "completed"]]);
    const goal = plans.move(id, "planning", { expectedRevision: goals.get(id).revision, reason: "Ajustar" });
    const view = plans.save(id, { expectedRevision: goal.revision, previousVersion: 1, plan: { summary: "Resumo", steps: [step("a"), step("c", { dependsOn: ["a"] })] } });
    expect(view.record!.plan.steps.map(({ status: current }) => current)).toEqual(["completed", "pending"]);
    plans.decide(id, { expectedRevision: view.goal.revision, planVersion: 2, definitionVersion: 1, decision: "approved" });
    await run(id, { planVersion: 2 });
    expect(send.mock.calls.map(([turn]) => turn.step.id)).toEqual(["a", "b", "c"]);
    expect(goals.get(id).status).toBe("completed");
  });
});

describe("migração 9", () => {
  const downgrade = (extra = "") => raw((connection) => {
    connection.pragma("foreign_keys = OFF");
    connection.exec(`DROP TABLE goal_run_events; DROP TABLE goal_step_attempts; DROP TABLE goal_runs; ${extra}`);
    connection.pragma("user_version = 8");
  });
  const version = () => raw((connection) => connection.pragma("user_version", { simple: true }));

  it("acrescenta as execuções a um banco da versão 8 e preserva o plano aprovado", async () => {
    const id = approved([step("a")]);
    const before = plans.view(id);
    store.close();
    downgrade();
    store = new SqliteControlRoomStore(path);
    connect();
    expect(version()).toBe(currentSchemaVersion);
    expect(plans.view(id)).toEqual(before);
    await run(id);
    expect(goals.get(id).status).toBe("completed");
  });

  it("uma falha no passo mantém a versão 8 intacta", () => {
    store.close();
    downgrade("CREATE TABLE goal_runs_open (id TEXT)");
    expect(() => new SqliteControlRoomStore(path)).toThrow("goal_runs_open");
    expect(version()).toBe(8);
    raw((connection) => connection.exec("DROP TABLE goal_runs_open"));
    store = new SqliteControlRoomStore(path);
  });

  it("os eventos só recebem acréscimos, e execuções e tentativas não são apagadas", async () => {
    await run(approved([step("a")]));
    for (const sql of ["UPDATE goal_run_events SET reason = 'x'", "DELETE FROM goal_run_events"]) expect(() => raw((connection) => connection.exec(sql)), sql).toThrow("append-only");
    for (const table of ["goal_runs", "goal_step_attempts"]) expect(() => raw((connection) => connection.exec(`DELETE FROM ${table}`)), table).toThrow("keeps its history");
  });
});
