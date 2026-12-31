import { randomUUID } from "node:crypto";
import { link, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import Database from "better-sqlite3";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { LocalGoalControls } from "../src/control-room/goal-controls.js";
import { GoalExecutor } from "../src/control-room/goal-executor.js";
import { LocalGoalPlanService } from "../src/control-room/goal-plans.js";
import { LocalGoalVerifier } from "../src/control-room/goal-verifier.js";
import { LocalGoalService } from "../src/control-room/goals.js";
import { ProjectAreas } from "../src/control-room/project-areas.js";
import { ControlRoomService } from "../src/core/control-room-service.js";
import type { LocalProject } from "../src/core/control-room.js";
import type { GoalStepDefinition } from "../src/core/goal-plan-types.js";
import type { GoalAnswerView, GoalDispatchResult, GoalPendingDecision, GoalStepDispatcher, GoalStepTurn } from "../src/core/goal-run-types.js";
import type { GoalCriterion } from "../src/core/goal-types.js";
import { SqliteControlRoomStore } from "../src/persistence/sqlite-control-room-store.js";

const provider = "sample-agent";
const status = (statusCode: number) => expect.objectContaining({ statusCode });
const human: GoalCriterion = { id: "ok", description: "Revisão", kind: "operator_review" };
const file = (path: string, expectation: "exists" | "absent" = "exists"): GoalCriterion => ({ id: "arquivo", description: "Arquivo", kind: "file", directoryId: null, path, expectation });
const command: GoalCriterion = { id: "testes", description: "Testes", kind: "command", directoryId: null, executable: "npm", args: ["test"], expectedExitCode: 0 };

let home: string;
let path: string;
let store: SqliteControlRoomStore;
let service: ControlRoomService;
let goals: LocalGoalService;
let plans: LocalGoalPlanService;
let executor: GoalExecutor;
let controls: LocalGoalControls;
let project: LocalProject;
let now: Date;
let send: ReturnType<typeof vi.fn<GoalStepDispatcher["send"]>>;

const answered = (change: Partial<Extract<GoalDispatchResult, { sent: true }>> = {}): GoalDispatchResult =>
  ({ sent: true, ok: true, tokens: 100, durationMs: 1_000, model: "small", executionId: null, failure: null, ...change });

function connect(): void {
  service = new ControlRoomService(store);
  const options = { store: store.goals, service, providers: () => [provider], now: () => now };
  goals = new LocalGoalService(options);
  plans = new LocalGoalPlanService({ ...options, goals });
  const verifier = new LocalGoalVerifier({ service, runs: store.goalRuns, now: () => now });
  executor = new GoalExecutor({ goals: store.goals, runs: store.goalRuns, check: (goal, record, steps) => { plans.assertRunnable(goal, record, steps); },
    dispatcher: { prepare: async () => ({ provider, model: null }), send }, verifier, now: () => now, onError: (error) => { throw error; } });
  const answers = { answer: (attemptId: string): GoalAnswerView => ({ attemptId, state: "available", text: "Resposta", truncated: false }) };
  controls = new LocalGoalControls({ goals, plans, store: store.goals, runs: store.goalRuns, executor, verifier, answers, now: () => now });
}

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), "eleazar-controles-"));
  path = join(home, "dados", "control-room.sqlite");
  await mkdir(join(home, "um", "src"), { recursive: true });
  await writeFile(join(home, "um", "guia.md"), "conteúdo");
  now = new Date("2026-01-10T12:00:00.000Z");
  send = vi.fn<GoalStepDispatcher["send"]>(async () => answered());
  store = new SqliteControlRoomStore(path);
  connect();
  project = service.registerProject({ name: "Um", directories: [{ path: join(home, "um") }] });
});
afterEach(async () => {
  store.close();
  await rm(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

function approved(criteria: GoalCriterion[], { step = {}, areaIds = [], maxAttempts = 10 }: { step?: Partial<GoalStepDefinition>; areaIds?: string[]; maxAttempts?: number } = {}): string {
  const draft = goals.create({ title: "Meta", objective: "Objetivo", projectId: project.id, areaIds, priority: "normal", criteria,
    limits: { deadline: "2026-01-11T12:00:00.000Z", maxTokens: 10_000, maxAttempts, maxStepsWithoutProgress: 3 },
    allowedProviders: [provider], routingStrategy: "balanced", autonomyProfile: "supervised" });
  const goal = plans.move(draft.id, "planning", { expectedRevision: draft.revision });
  const view = plans.save(goal.id, { expectedRevision: goal.revision, previousVersion: null, plan: { summary: "Resumo", steps: [{
    id: "a", title: "Etapa a", description: "Descrição", instructions: "Ler", projectId: project.id, areaIds, dependsOn: [], goalCriterionIds: criteria.map(({ id }) => id), criteria: [],
    suggested: null, estimates: { tokens: null, durationMinutes: null }, limits: { maxTokens: 1_000, maxDurationMinutes: 60, maxAttempts: Math.min(2, maxAttempts) },
    permissions: { create: false, edit: false, targets: [] }, priority: "normal", ...step }] } });
  plans.decide(goal.id, { expectedRevision: view.goal.revision, planVersion: 1, definitionVersion: 1, decision: "approved" });
  return goal.id;
}
const request = (id: string, change: object = {}) =>
  ({ requestId: randomUUID(), expectedRevision: goals.get(id).revision, planVersion: 1, definitionVersion: 1, confirmExternal: true, ...change });
async function start(id: string): Promise<void> {
  controls.start(id, request(id));
  await executor.settled(id);
}
async function resume(id: string, change: object = {}): Promise<void> {
  now = new Date(now.getTime() + 60_000);
  controls.resume(id, request(id, { confirmResume: true, ...change }));
  await executor.settled(id);
}
function decide(id: string, { attemptId, source, criterionId }: GoalPendingDecision, change: object = {}) {
  now = new Date(now.getTime() + 60_000);
  return controls.review(id, { requestId: randomUUID(), expectedRevision: goals.get(id).revision, attemptId, source, criterionId, accepted: true, ...change });
}
const untilAborted = (result: GoalDispatchResult) => ({ signal }: GoalStepTurn) => new Promise<GoalDispatchResult>((resolve) => {
  signal.addEventListener("abort", () => { resolve(result); }, { once: true });
});

describe("verificação do host", () => {
  it("conclui sozinho só o que observou, na etapa e na meta", async () => {
    const id = approved([file("guia.md")]);
    await start(id);
    expect(goals.get(id)).toMatchObject({ status: "completed", completion: { checks: [{ criterionId: "arquivo", kind: "file", exists: true }] } });
    expect(store.goalRuns.listGoalStepAttempts(id)[0]!.checks).toMatchObject({ goal: [{ kind: "file", exists: true }], step: [] });
  });

  it("um arquivo que falta reprova, e o operador não substitui a observação", async () => {
    const id = approved([file("src/falta.md")]);
    await start(id);
    expect(store.goalRuns.listGoalStepAttempts(id)).toMatchObject([{ state: "failed", checks: { goal: [{ exists: false }] } }]);
    expect(controls.view(id)).toMatchObject({ goal: { status: "paused" }, decisions: [], next: { action: "retry" } });
  });

  it("não segue vínculos nem sai do escopo, da política ou dos nomes permitidos", async () => {
    await link(join(home, "um", "guia.md"), join(home, "um", "src", "copia.md"));
    await writeFile(join(home, "um", ".env"), "x");
    const areaId = new ProjectAreas(service).create(project.id, project.directories[0]!.id, "src", "Código").id;
    const verifier = new LocalGoalVerifier({ service, runs: store.goalRuns, now: () => now });
    const inspect = (criterion: GoalCriterion, areaIds: string[] = []) => {
      const goal = goals.create({ title: "Meta", objective: "Objetivo", projectId: project.id, areaIds, priority: "normal", criteria: [criterion],
        limits: { deadline: "2026-01-11T12:00:00.000Z", maxTokens: 1, maxAttempts: 1, maxStepsWithoutProgress: 1 },
        allowedProviders: [provider], routingStrategy: "balanced", autonomyProfile: "supervised" });
      return verifier.inspect({ goal, planVersion: 1, step: null, attempt: null })[0]!;
    };
    expect(inspect(file("src/novo.md", "absent"), [areaId]).check).toMatchObject({ exists: false });
    expect(inspect(file("guia.md"), [areaId])).toMatchObject({ check: null, hostIssue: expect.stringContaining("fora das Áreas") });
    for (const name of ["src/copia.md", ".env", "src", "node_modules/a.js"]) {
      const found = inspect(file(name));
      expect(found, name).toMatchObject({ check: null, hostIssue: expect.any(String) });
      expect(found.hostIssue).not.toContain(home);
    }
    store.saveAreaAutonomy(areaId, { profile: "advanced", rules: { read: "deny" }, paths: [] });
    expect(inspect(file("src/novo.md"))).toMatchObject({ check: null, hostIssue: expect.stringContaining("política") });
  });

  it("um comando nunca roda: espera uma confirmação com motivo, gravada e definitiva", async () => {
    const id = approved([command]);
    await start(id);
    const [pending] = controls.view(id).decisions;
    expect(pending).toMatchObject({ stepId: "a", criterionId: "testes", kind: "command", hostIssue: expect.stringContaining("não executa comandos") });
    expect(() => decide(id, pending!)).toThrow(status(400));
    expect(() => decide(id, pending!, { reason: `ghp_${"a".repeat(24)}` })).toThrow(status(400));
    decide(id, pending!, { reason: "Rodei os testes no terminal" });
    expect(send).toHaveBeenCalledOnce();
    await resume(id);
    const [final] = controls.view(id).decisions;
    expect(final).toMatchObject({ attemptId: null, stepId: null, criterionId: "testes" });
    decide(id, final!, { reason: "Conferido de novo" });
    await resume(id);
    expect(goals.get(id)).toMatchObject({ status: "completed", completion: { checks: [{ kind: "operator_confirmation", accepted: true }] } });
    expect(send).toHaveBeenCalledOnce();
    expect(controls.view(id).reviews).toMatchObject([{ reason: "Rodei os testes no terminal" }, { attemptId: null, reason: "Conferido de novo" }]);
    const connection = new Database(path);
    try { for (const sql of ["UPDATE goal_reviews SET accepted = 0", "DELETE FROM goal_reviews"]) expect(() => connection.exec(sql), sql).toThrow("append-only"); }
    finally { connection.close(); }
  });
});

describe("decisões do operador", () => {
  it("a resposta do agente não decide, e a decisão não retoma a meta", async () => {
    const id = approved([human]);
    await start(id);
    const { decisions, next } = controls.view(id);
    expect(decisions).toMatchObject([{ criterionId: "ok", hostIssue: null }]);
    expect(next).toMatchObject({ action: "verify" });
    expect(controls.answer(id, decisions[0]!.attemptId!)).toMatchObject({ state: "available" });
    expect(() => controls.answer(id, "outra")).toThrow(status(404));
    expect(() => controls.resume(id, request(id, { confirmResume: true }))).toThrow("aguardando a sua decisão");
    expect(decide(id, decisions[0]!)).toMatchObject({ goal: { status: "paused" }, active: false, decisions: [] });
  });

  it("repetir o pedido grava uma vez, e revisão antiga ou reuso do identificador é recusado", async () => {
    const id = approved([human]);
    await start(id);
    const { attemptId, source, criterionId } = controls.view(id).decisions[0]!;
    const body = { requestId: randomUUID(), expectedRevision: goals.get(id).revision, attemptId, source, criterionId, accepted: true };
    expect(() => controls.review(id, { ...body, expectedRevision: 1 })).toThrow(status(409));
    controls.review(id, body);
    controls.review(id, body);
    expect(controls.view(id).reviews).toHaveLength(1);
    expect(() => controls.review(id, { ...body, accepted: false, reason: "Outra" })).toThrow("outra decisão");
  });

  it("uma recusa reprova a etapa, e repetir exige confirmar a tentativa exata", async () => {
    const id = approved([human]);
    await start(id);
    const [pending] = controls.view(id).decisions;
    expect(() => decide(id, pending!, { accepted: false })).toThrow(status(400));
    decide(id, pending!, { accepted: false, reason: "Incompleto" });
    await resume(id);
    expect(controls.view(id)).toMatchObject({ goal: { status: "paused" }, next: { action: "retry", attemptId: pending!.attemptId } });
    expect(() => controls.resume(id, request(id, { confirmResume: true }))).toThrow("Confirme a tentativa");
    expect(() => controls.resume(id, request(id, { retryAttemptId: pending!.attemptId }))).toThrow(status(400));
    expect(send).toHaveBeenCalledOnce();
    await resume(id, { retryAttemptId: pending!.attemptId });
    expect(send).toHaveBeenCalledTimes(2);
    expect(controls.view(id).decisions).toHaveLength(1);
  });

  it("a última tentativa da meta ainda pode ser verificada depois de um reinício", async () => {
    const id = approved([human], { maxAttempts: 1 });
    await start(id);
    decide(id, controls.view(id).decisions[0]!);
    store.close();
    store = new SqliteControlRoomStore(path);
    connect();
    expect(executor.recoverInterrupted()).toBe(0);
    await resume(id);
    decide(id, controls.view(id).decisions[0]!);
    await resume(id);
    expect(goals.get(id)).toMatchObject({ status: "completed", usage: { attempts: 1 } });
    expect(send).toHaveBeenCalledOnce();
  });
});

describe("controles", () => {
  it("início e retomada são pedidos diferentes, e repetir um deles não envia de novo", async () => {
    const id = approved([human]);
    expect(() => controls.resume(id, request(id, { confirmResume: true }))).toThrow(status(409));
    const body = request(id);
    const run = controls.start(id, body);
    expect(controls.start(id, body).id).toBe(run.id);
    await executor.settled(id);
    expect(() => controls.start(id, request(id))).toThrow("retomada com confirmação");
    expect(send).toHaveBeenCalledOnce();
  });

  it("a pausa interrompe o turno e o cancelamento também, sem precisar da revisão", async () => {
    const id = approved([human]);
    send.mockImplementation(untilAborted(answered({ ok: false, tokens: 40 })));
    controls.start(id, request(id));
    await vi.waitFor(() => { expect(send).toHaveBeenCalledOnce(); });
    expect(() => controls.replan(id, { expectedRevision: goals.get(id).revision, reason: "Mudar" })).toThrow("Pause a meta");
    expect(controls.pause(id).active).toBe(true);
    await executor.settled(id);
    const { next } = controls.view(id);
    expect(next).toMatchObject({ action: "retry" });
    controls.resume(id, request(id, { confirmResume: true, retryAttemptId: next!.action === "retry" ? next!.attemptId : null }));
    await vi.waitFor(() => { expect(send).toHaveBeenCalledTimes(2); });
    expect(controls.cancel(id, { reason: "Desisti" })).toMatchObject({ goal: { status: "cancelled" }, active: true });
    expect(send.mock.calls[1]![0].signal.aborted).toBe(true);
    await executor.settled(id);
    expect(controls.view(id)).toMatchObject({ goal: { status: "cancelled", usage: { tokens: 80 } }, run: { status: "stopped" }, active: false, next: null });
  });

  it("um envio sem resultado conhecido só segue com outro plano", async () => {
    const id = approved([human]);
    send.mockRejectedValueOnce(new Error("caiu"));
    await start(id);
    const { next } = controls.view(id);
    expect(next).toMatchObject({ action: "replan" });
    const retryAttemptId = store.goalRuns.listGoalStepAttempts(id)[0]!.id;
    expect(() => controls.resume(id, request(id, { confirmResume: true, retryAttemptId }))).toThrow("não será repetido");
    expect(controls.replan(id, { expectedRevision: goals.get(id).revision, reason: "Envio incerto" })).toMatchObject({ status: "planning", approval: null });
    expect(controls.view(id)).toMatchObject({ next: null, decisions: [] });
    expect(send).toHaveBeenCalledOnce();
  });

  it("o despachante percebe a perda da execução antes de enviar", async () => {
    const id = approved([human]);
    send.mockImplementationOnce(async (turn) => {
      expect(() => { turn.assertCurrent(); }).not.toThrow();
      goals.cancel(id, goals.get(id).revision);
      expect(() => { turn.assertCurrent(); }).toThrow(status(409));
      return { sent: false, failure: "Recusado." };
    });
    await start(id);
    expect(controls.view(id)).toMatchObject({ goal: { status: "cancelled", usage: { attempts: 0 } }, attempts: [{ state: "not_sent" }] });
  });
});
