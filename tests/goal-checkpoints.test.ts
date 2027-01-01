import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import type { Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";

import Database from "better-sqlite3";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { runGit } from "../src/adapters/git-runner.js";
import { createGoalExecution, type GoalExecution } from "../src/control-room/goal-execution.js";
import { LocalGoalPlanService } from "../src/control-room/goal-plans.js";
import { LocalGoalService } from "../src/control-room/goals.js";
import { createControlRoomApi } from "../src/control-room/local-api.js";
import { ProjectAreas } from "../src/control-room/project-areas.js";
import { taskKinds, type AgentAdapter, type AgentRunRequest, type AgentRunResult } from "../src/core/contracts.js";
import { ControlRoomService } from "../src/core/control-room-service.js";
import type { LocalProject } from "../src/core/control-room.js";
import { GitWorktreeProvisioner } from "../src/core/git-worktree-provisioner.js";
import { goalSendState } from "../src/core/goal-run.js";
import type { GoalCheckpoint } from "../src/core/goal-run-types.js";
import { ProviderRegistry } from "../src/core/provider-registry.js";
import { SqliteControlRoomStore } from "../src/persistence/sqlite-control-room-store.js";
import { descriptorOf } from "./helpers.js";

let home: string;
let database: string;
let store: SqliteControlRoomStore;
let goals: LocalGoalService;
let plans: LocalGoalPlanService;
let execution: GoalExecution;
let project: LocalProject;
let areaId: string;
let server: Server;
let base: string;
/** The simulated agent. No provider is ever started. */
let run: ReturnType<typeof vi.fn<(request: AgentRunRequest) => Promise<AgentRunResult>>>;

const answer = (change: Partial<AgentRunResult> = {}): AgentRunResult => ({ provider: "claude", status: "success", response: "Feito", durationMs: 5, usage: { total: 100 }, ...change });
/** Works like a real turn: tells that it began, asks the guard and writes the expected file. */
const work = async (request: AgentRunRequest): Promise<AgentRunResult> => {
  request.onUpdate!({ sessionId: "s", kind: "agent_message_chunk", payload: { content: { type: "text", text: "RESPOSTA_PRIVADA" } } });
  const target = join(request.cwd, "novo.ts");
  expect(request.guardWrite!({ toolCallId: "t", path: target }, "approve")).toBeNull();
  await writeFile(target, "novo\n");
  return answer();
};

beforeEach(async () => {
  home = await realpath(await mkdtemp(join(tmpdir(), "eleazar-checkpoints-")));
  const repository = join(home, "repo");
  await mkdir(join(repository, "src"), { recursive: true });
  await writeFile(join(repository, "src", "app.ts"), "antes\n");
  await runGit(repository, ["init", "--quiet"]);
  await runGit(repository, ["add", "."]);
  await runGit(repository, ["-c", "user.name=Teste", "-c", "user.email=teste@example.invalid", "-c", "commit.gpgsign=false", "commit", "--quiet", "-m", "inicio"]);
  database = join(home, "dados", "control-room.sqlite");
  store = new SqliteControlRoomStore(database);
  const service = new ControlRoomService(store);
  project = service.registerProject({ name: "Repo", path: repository });
  areaId = new ProjectAreas(service).create(project.id, project.directories[0]!.id, "src", "Código").id;
  store.saveAutonomy(project.id, { profile: "automatic", rules: {}, paths: [] });
  run = vi.fn<(request: AgentRunRequest) => Promise<AgentRunResult>>(work);
  const adapter: AgentAdapter = { provider: "claude", supportedTasks: new Set(taskKinds), run: (request) => run(request),
    health: async () => ({ provider: "claude", available: true, authenticated: true, detail: "teste" }),
    verify: async () => ({ provider: "claude", connected: true, authenticated: true, detail: "teste", models: [{ id: "small", name: "Small" }], defaultModel: "small", checkedAt: new Date().toISOString() }) };
  const options = { store: store.goals, service, providers: () => ["claude"] };
  goals = new LocalGoalService(options);
  plans = new LocalGoalPlanService({ ...options, goals });
  execution = createGoalExecution({ goals, plans, store: store.goals, runs: store.goalRuns, service, registry: new ProviderRegistry([{ descriptor: descriptorOf("claude"), adapter }]),
    consumption: store.consumption, quota: () => null, routing: { previewRouting: async () => { throw new Error("não usado"); } }, approvals: "operator", audit: store.goalActions,
    isolation: { store: store.goalWorktrees, git: runGit, provisioner: new GitWorktreeProvisioner(join(home, "dados", "goal-worktrees"), runGit) } });
  server = createControlRoomApi({ service, goals, goalPlans: plans, goalExecution: execution });
  await new Promise<void>((resolve) => { server.listen(0, "127.0.0.1", resolve); });
  base = `http://127.0.0.1:${(server.address() as { port: number }).port}/api/control-room/goals`;
});
afterEach(async () => {
  await new Promise<void>((resolve) => { server.close(() => { resolve(); }); server.closeAllConnections(); });
  await execution.executor.closeAll();
  store.close();
  await rm(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

function approved(): string {
  const draft = goals.create({ title: "Criar módulo", objective: "Objetivo", projectId: project.id, areaIds: [areaId], priority: "normal",
    criteria: [{ id: "novo", description: "Arquivo criado", kind: "file", directoryId: null, path: "src/novo.ts", expectation: "exists" }],
    limits: { deadline: new Date(Date.now() + 86_400_000).toISOString(), maxTokens: 10_000, maxAttempts: 10, maxStepsWithoutProgress: 3 },
    allowedProviders: ["claude"], routingStrategy: "balanced", autonomyProfile: "automatic", permissions: { preset: "development" } });
  const { revision } = plans.move(draft.id, "planning", { expectedRevision: draft.revision });
  const view = plans.save(draft.id, { expectedRevision: revision, previousVersion: null, plan: { summary: "Resumo", steps: [{
    id: "a", title: "Etapa a", description: "Descrição", instructions: "Fazer a", projectId: project.id, areaIds: [areaId], dependsOn: [], goalCriterionIds: ["novo"], criteria: [],
    suggested: { provider: "claude", model: "small" }, estimates: { tokens: null, durationMinutes: null }, limits: { maxTokens: 1_000, maxDurationMinutes: 60, maxAttempts: 3 },
    permissions: { create: true, edit: true, targets: [{ areaId, directoryId: null, path: "." }] }, priority: "normal" }] } });
  plans.decide(draft.id, { expectedRevision: view.goal.revision, planVersion: 1, definitionVersion: 1, decision: "approved" });
  return draft.id;
}
const request = (id: string, change: object = {}) =>
  ({ requestId: randomUUID(), expectedRevision: goals.get(id).revision, planVersion: 1, definitionVersion: 1, confirmExternal: true, ...change });
async function start(id: string): Promise<void> { execution.controls.start(id, request(id)); await execution.executor.settled(id); }
async function resume(id: string, change: object = {}): Promise<void> {
  execution.controls.resume(id, request(id, { confirmResume: true, ...change }));
  await execution.executor.settled(id);
}
/** Leaves what a host killed at that point of the send leaves, and recovers it through another connection. */
function crash(id: string, phases: ReadonlyArray<"dispatching" | "confirmed">, tracked = true): void {
  const now = new Date();
  const { id: runId } = store.goalRuns.startGoalRun({ id: randomUUID(), goalId: id, expectedRevision: goals.get(id).revision, planVersion: 1, definitionVersion: 1, now }, () => undefined).run;
  const attempt = store.goalRuns.beginGoalStep({ runId, stepId: "a", provider: "claude", model: "small", expectedRevision: goals.get(id).revision, now, ...(tracked ? { tracked: true as const } : {}) }, () => undefined);
  for (const phase of phases) store.goalRuns.markGoalDispatch(attempt.id, phase, now);
  const next = new SqliteControlRoomStore(database);
  try { expect([next.goalRuns.recoverGoalRuns(now), next.goalRuns.recoverGoalRuns(now)]).toEqual([1, 0]); } finally { next.close(); }
  // The host that was gone can no longer declare a send.
  expect(() => { store.goalRuns.markGoalDispatch(attempt.id, "dispatching", now); }).toThrow("já terminou");
}
const checkpoints = (id: string) => store.goalRuns.listGoalCheckpoints(id);

describe("estado do envio", () => {
  it("só prova que não foi enviado com a marca do host", () => {
    const sending = { state: "sending" as const, tokens: null, answeredAt: null };
    expect([null, "reserved", "dispatching", "confirmed"].map((phase) => goalSendState(sending, phase as Parameters<typeof goalSendState>[1]))).toEqual(["uncertain", "not_started", "dispatching", "confirmed"]);
    const cut = { ...sending, state: "interrupted" as const };
    expect([goalSendState(cut, "dispatching"), goalSendState(cut, null), goalSendState({ ...cut, tokens: 5 }, null), goalSendState({ ...cut, state: "not_sent" }, "dispatching")])
      .toEqual(["uncertain", "uncertain", "confirmed", "not_started"]);
  });

  it("uma queda antes da entrega libera a reserva, e só uma retomada explícita envia", async () => {
    const id = approved();
    crash(id, []);
    expect(run).not.toHaveBeenCalled();
    expect(store.goalRuns.listGoalStepAttempts(id)).toMatchObject([{ state: "not_sent" }]);
    expect(store.goals.listGoalReservations(id)).toMatchObject([{ state: "released" }]);
    expect(execution.controls.view(id)).toMatchObject({ goal: { status: "paused", usage: { attempts: 0, tokensComplete: true } }, next: { action: "send", stepId: "a" },
      checkpoint: { moment: "run_ended", next: { action: "send" }, limits: { tokens: 10_000, attempts: 10 } } });
    expect(checkpoints(id).find(({ moment }) => moment === "step_not_sent")).toMatchObject({ send: "not_started", phase: "after" });
    await resume(id);
    expect(run).toHaveBeenCalledOnce();
    expect(goals.get(id)).toMatchObject({ status: "completed", usage: { attempts: 1 } });
  });

  it.each([
    ["durante a entrega", ["dispatching"], true, "uncertain"], ["depois de o agente começar", ["dispatching", "confirmed"], true, "confirmed"], ["sem a marca do host", [], false, "uncertain"]
  ] as const)("uma queda %s nunca reenvia", (_name, phases, tracked, send) => {
    const id = approved();
    crash(id, phases, tracked);
    expect(checkpoints(id).find(({ moment }) => moment === "step_interrupted")).toMatchObject({ send });
    const view = execution.controls.view(id);
    expect(view).toMatchObject({ goal: { status: "paused", usage: { attempts: 1, tokensComplete: false } }, next: { action: "replan" }, checkpoint: { limits: { tokens: 9_000 } } });
    const attemptId = view.attempts[0]!.id;
    for (const change of [{}, { retryAttemptId: attemptId }]) expect(() => execution.controls.resume(id, request(id, { confirmResume: true, ...change }))).toThrow("não será repetido");
    expect(run).not.toHaveBeenCalled();
  });

  it("não envia nem conta consumo quando o banco não aceita a marca", async () => {
    vi.spyOn(store.goalRuns, "markGoalDispatch").mockImplementation(() => { throw new Error("disco cheio"); });
    const id = approved();
    await start(id);
    expect(run).not.toHaveBeenCalled();
    expect(store.goalRuns.listGoalStepAttempts(id)).toMatchObject([{ state: "not_sent" }]);
    expect(goals.get(id)).toMatchObject({ status: "paused", usage: { attempts: 0 } });
    expect(store.consumption.list()).toEqual([]);
  });
});

describe("checkpoints", () => {
  it("guarda o antes e o depois de cada operação, sem conteúdo, e não pode ser alterado", async () => {
    const id = approved();
    await start(id);
    const found = checkpoints(id);
    expect(found.map(({ sequence, moment, phase, send }) => [sequence, moment, phase, send])).toEqual([
      [1, "run_started", "after", null], [2, "step_sending", "before", "not_started"], [3, "step_dispatching", "before", "dispatching"], [4, "step_confirmed", "after", "confirmed"],
      [5, "step_answered", "after", "confirmed"], [6, "step_completed", "after", "confirmed"], [7, "run_ended", "after", null]
    ]);
    expect(found[1]).toMatchObject({ status: "running", planVersion: 1, definitionVersion: 1, attempt: 1, progress: { completed: 0, total: 1 }, limits: { tokens: 9_000, attempts: 9 }, next: { action: "send" } });
    expect(found[2]).toMatchObject({ next: { action: "replan" }, worktrees: [{ directoryId: project.directories[0]!.id, digest: expect.stringMatching(/^[a-f0-9]{64}$/) }] });
    expect(found[4]).toMatchObject({ usage: { tokens: 100, attempts: 1 }, limits: { tokens: 9_900, attempts: 9 }, next: { action: "verify" }, nextReason: expect.stringContaining("sem novo envio") });
    expect(found[4]!.worktrees[0]!.digest).not.toBe(found[2]!.worktrees[0]!.digest);
    expect(found.at(-1)).toMatchObject({ status: "completed", progress: { completed: 1, total: 1 }, approvals: { pending: 0, decided: 0 }, next: null });
    const text = JSON.stringify(found);
    for (const secret of ["RESPOSTA_PRIVADA", "novo.ts", JSON.stringify(home).slice(1, -1)]) expect(text).not.toContain(secret);
    const connection = new Database(database);
    try {
      for (const table of ["goal_checkpoints", "goal_send_phases", "goal_worktree_states"]) {
        for (const sql of [`UPDATE ${table} SET at = 'x'`, `DELETE FROM ${table}`]) expect(() => connection.exec(sql), sql).toThrow("append-only");
      }
      expect(connection.pragma("foreign_key_check")).toEqual([]);
    } finally { connection.close(); }
  });

  it("a API pagina e recusa filtros inválidos", async () => {
    const id = approved();
    await start(id);
    const page = async (path: string) => {
      const response = await fetch(`${base}/${path}`);
      return { status: response.status, cache: response.headers.get("cache-control"), body: await response.json() as { items: GoalCheckpoint[]; next: number | null } };
    };
    expect(await page(`${id}/execution/checkpoints?limit=5`)).toMatchObject({ status: 200, cache: "no-store", body: { items: [{ sequence: 1 }, {}, {}, {}, { sequence: 5 }], next: 5 } });
    expect((await page(`${id}/execution/checkpoints?after=5`)).body).toMatchObject({ items: [{ sequence: 6 }, { sequence: 7 }], next: null });
    for (const query of ["limit=0", "limit=501", "after=-1", "decision=refused", "limit=1&limit=2"]) expect((await page(`${id}/execution/checkpoints?${query}`)).status, query).toBe(400);
    expect((await page("ausente/execution/checkpoints")).status).toBe(404);
  });
});

describe("mudanças externas na worktree", () => {
  it("bloqueia a retomada até o operador aceitar exatamente o que mudou", async () => {
    run.mockResolvedValueOnce(answer({ status: "error", response: "" }));
    const id = approved();
    await start(id);
    const { next } = execution.controls.view(id);
    expect(next).toMatchObject({ action: "retry" });
    const retryAttemptId = (next as { attemptId: string }).attemptId;
    const file = join(store.goalWorktrees.listGoalWorktrees(id)[0]!.path, "src", "app.ts");
    await writeFile(file, "por fora\n");

    await resume(id, { retryAttemptId });
    expect(run).toHaveBeenCalledOnce();
    const { goal, changes } = execution.controls.view(id);
    expect(goal).toMatchObject({ status: "paused", statusReason: expect.stringContaining("mudou fora do Eleazar"), usage: { attempts: 1 } });
    expect(changes).toHaveLength(1);
    for (const acceptChanges of [[], ["0".repeat(64)]]) expect(() => execution.controls.resume(id, request(id, { confirmResume: true, retryAttemptId, acceptChanges }))).toThrow("acceptChanges");

    // Another change after the one that was seen is not covered by the answer.
    await writeFile(file, "por fora, de novo\n");
    await resume(id, { retryAttemptId, acceptChanges: [changes[0]!.digest] });
    expect(run).toHaveBeenCalledOnce();
    const [last] = execution.controls.view(id).changes;
    expect(last!.digest).not.toBe(changes[0]!.digest);

    await resume(id, { retryAttemptId, acceptChanges: [last!.digest] });
    expect(run).toHaveBeenCalledTimes(2);
    expect(execution.controls.view(id)).toMatchObject({ goal: { status: "completed" }, changes: [] });
    expect(await readFile(file, "utf8")).toBe("por fora, de novo\n");
  }, 20_000);
});
