import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import type { Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { createGoalExecution, type GoalExecution } from "../src/control-room/goal-execution.js";
import { LocalGoalPlanService } from "../src/control-room/goal-plans.js";
import { GoalRunFeed } from "../src/control-room/goal-run-feed.js";
import { LocalGoalService } from "../src/control-room/goals.js";
import { HostMaintenance } from "../src/control-room/host-maintenance.js";
import { createControlRoomApi } from "../src/control-room/local-api.js";
import { taskKinds, type AgentAdapter, type AgentRunRequest, type AgentRunResult } from "../src/core/contracts.js";
import { ControlRoomService } from "../src/core/control-room-service.js";
import type { LocalProject } from "../src/core/control-room.js";
import type { GoalAnswerView, GoalRun, GoalRunView } from "../src/core/goal-run-types.js";
import type { Goal } from "../src/core/goal-types.js";
import { ProviderRegistry } from "../src/core/provider-registry.js";
import { SqliteControlRoomStore } from "../src/persistence/sqlite-control-room-store.js";
import { descriptorOf } from "./helpers.js";

const provider = "sample-agent";
interface Shown { id: string; kind: string; sequence: number }

let home: string;
let store: SqliteControlRoomStore;
let service: ControlRoomService;
let goals: LocalGoalService;
let plans: LocalGoalPlanService;
let execution: GoalExecution;
let host: HostMaintenance;
let project: LocalProject;
let base: string;
let servers: Server[];
let run: ReturnType<typeof vi.fn<(request: AgentRunRequest) => Promise<AgentRunResult>>>;

const answer = (change: Partial<AgentRunResult> = {}): AgentRunResult => ({ provider, status: "success", response: "ACHADO_DO_AGENTE", durationMs: 5, usage: { total: 100 }, ...change });
/** A turn that only ends when it is interrupted. */
const hanging = (request: AgentRunRequest) => new Promise<AgentRunResult>((resolve) => {
  request.signal!.addEventListener("abort", () => { resolve(answer({ status: "error", response: "", usage: { total: 30 } })); }, { once: true });
});

/** The same assembly and order of the host. Returns how many runs were recovered before listening. */
async function boot(): Promise<number> {
  store = new SqliteControlRoomStore(join(home, "dados", "control-room.sqlite"));
  service = new ControlRoomService(store);
  const adapter: AgentAdapter = {
    provider, supportedTasks: new Set(taskKinds), run: (request) => run(request),
    health: async () => ({ provider, available: true, authenticated: true, detail: "teste" }),
    verify: async () => ({ provider, connected: true, authenticated: true, detail: "conta@privada", models: [{ id: "small", name: "Small" }], defaultModel: "small", checkedAt: new Date().toISOString() })
  };
  const registry = new ProviderRegistry([{ descriptor: descriptorOf(provider, { areaExecution: true, supportsAutonomy: true }), adapter }]);
  const providers = () => registry.ids();
  goals = new LocalGoalService({ store: store.goals, service, providers, onChanged: (id) => { execution.executor.pause(id); } });
  plans = new LocalGoalPlanService({ goals, store: store.goals, service, providers });
  execution = createGoalExecution({ goals, plans, store: store.goals, runs: store.goalRuns, service, registry, consumption: store.consumption, quota: () => null,
    routing: { previewRouting: async () => { throw new Error("não usado"); } } });
  const recovered = execution.executor.recoverInterrupted();
  host = new HostMaintenance({ busy: () => execution.executor.hasActive() ? ["meta em execução"] : [], backup: async () => { throw new Error("não usado"); } });
  base = await listen(createControlRoomApi({ service, goals, goalPlans: plans, goalExecution: execution, host }));
  return recovered;
}
async function listen(server: Server): Promise<string> {
  servers.push(server);
  await new Promise<void>((resolve) => { server.listen(0, "127.0.0.1", resolve); });
  return `http://127.0.0.1:${(server.address() as { port: number }).port}/api/control-room/goals`;
}
async function halt(): Promise<void> {
  for (const server of servers.splice(0)) await new Promise<void>((resolve) => { server.close(() => { resolve(); }); server.closeAllConnections(); });
  await execution.executor.closeAll();
  store.close();
}

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), "eleazar-execucao-api-"));
  await mkdir(join(home, "um"));
  await writeFile(join(home, "um", "guia.md"), "conteúdo");
  servers = [];
  run = vi.fn<(request: AgentRunRequest) => Promise<AgentRunResult>>(async () => answer());
  await boot();
  project = service.registerProject({ name: "Um", directories: [{ path: join(home, "um") }] });
});
afterEach(async () => {
  vi.restoreAllMocks();
  await halt();
  await rm(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

function approved(): string {
  const draft = goals.create({ title: "Meta", objective: "Objetivo", projectId: project.id, areaIds: [], priority: "normal",
    criteria: [{ id: "guia", description: "Guia", kind: "file", directoryId: null, path: "guia.md", expectation: "exists" }, { id: "ok", description: "Revisão", kind: "operator_review" }],
    limits: { deadline: new Date(Date.now() + 86_400_000).toISOString(), maxTokens: 10_000, maxAttempts: 10, maxStepsWithoutProgress: 3 },
    allowedProviders: [provider], routingStrategy: "balanced", autonomyProfile: "supervised" });
  const goal = plans.move(draft.id, "planning", { expectedRevision: draft.revision });
  const view = plans.save(goal.id, { expectedRevision: goal.revision, previousVersion: null, plan: { summary: "Resumo", steps: [{
    id: "a", title: "Etapa a", description: "Descrição", instructions: "Ler o guia", projectId: project.id, areaIds: [], dependsOn: [], goalCriterionIds: ["guia", "ok"], criteria: [],
    suggested: { provider, model: "small" }, estimates: { tokens: null, durationMinutes: null }, limits: { maxTokens: 1_000, maxDurationMinutes: 60, maxAttempts: 3 },
    permissions: { create: false, edit: false, targets: [] }, priority: "normal" }] } });
  plans.decide(goal.id, { expectedRevision: view.goal.revision, planVersion: 1, definitionVersion: 1, decision: "approved" });
  return goal.id;
}
const body = (id: string, change: object = {}) =>
  ({ requestId: randomUUID(), expectedRevision: goals.get(id).revision, planVersion: 1, definitionVersion: 1, confirmExternal: true, ...change });
async function call<T = { error: string }>(path: string, sent?: unknown): Promise<{ status: number; body: T }> {
  const response = await fetch(`${base}/${path}`, sent === undefined ? {} : { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(sent) });
  return { status: response.status, body: await response.json() as T };
}
const view = async (id: string) => (await call<GoalRunView>(`${id}/execution`)).body;
async function send(id: string, action: "start" | "resume" | "retry", change: object = {}): Promise<void> {
  expect((await call(`${id}/execution/${action}`, body(id, change))).status, action).toBe(202);
  await execution.executor.settled(id);
}
async function accept(id: string): Promise<void> {
  const { attemptId, source, criterionId } = (await view(id)).decisions[0]!;
  const reviewed = await call(`${id}/execution/review`, { requestId: randomUUID(), expectedRevision: goals.get(id).revision, attemptId, source, criterionId, accepted: true });
  expect(reviewed.status).toBe(200);
}

/** Follows the stream until it ends or `stop` is called. */
async function follow(id: string, after?: number) {
  const controller = new AbortController();
  const response = await fetch(`${base}/${id}/execution/events`, { signal: controller.signal, headers: after === undefined ? {} : { "last-event-id": `${id}:${after}` } });
  expect(response.status).toBe(200);
  const events: Shown[] = [];
  let raw = "";
  const done = (async () => {
    const decoder = new TextDecoder();
    let pending = "";
    try {
      for await (const chunk of response.body!) {
        const text = decoder.decode(chunk as Uint8Array, { stream: true });
        raw += text;
        pending += text;
        const blocks = pending.split("\n\n");
        pending = blocks.pop()!;
        for (const block of blocks) {
          const data = /^data: (.*)$/m.exec(block)?.[1];
          if (data) events.push(JSON.parse(data) as Shown);
        }
      }
    } catch { /* interrupted by the test or by the host */ }
  })();
  return { events, done, raw: () => raw, kinds: () => events.map(({ kind }) => kind), stop: () => { controller.abort(); } };
}

describe("API da execução", () => {
  it("percorre início, evidência, resposta, decisões e conclusão com um único envio", async () => {
    const id = approved();
    const first = body(id);
    const started = await call<GoalRun>(`${id}/execution/start`, first);
    expect(started).toMatchObject({ status: 202, body: { id: first.requestId, status: "running" } });
    expect((await call<GoalRun>(`${id}/execution/start`, first)).body.id).toBe(first.requestId);
    await execution.executor.settled(id);

    const paused = await view(id);
    expect(paused).toMatchObject({ goal: { status: "paused", usage: { tokens: 100 } }, active: false, next: { action: "verify" },
      attempts: [{ state: "verifying", checks: { goal: [{ kind: "file", exists: true }] } }], decisions: [{ criterionId: "ok" }] });
    const attemptId = paused.attempts[0]!.id;
    const read = await fetch(`${base}/${id}/execution/answers/${attemptId}`);
    expect(read.headers.get("cache-control")).toBe("no-store");
    expect(await read.json() as GoalAnswerView).toMatchObject({ state: "available", text: "ACHADO_DO_AGENTE" });
    expect((await call(`${id}/execution/answers/outra`)).status).toBe(404);
    expect(JSON.stringify(paused)).not.toContain("ACHADO_DO_AGENTE");

    expect((await call(`${id}/execution/resume`, body(id, { confirmResume: true }))).status).toBe(409);
    await accept(id);
    expect(goals.get(id).status).toBe("paused");
    await send(id, "resume", { confirmResume: true });
    await accept(id);
    await send(id, "resume", { confirmResume: true });
    expect(await view(id)).toMatchObject({ goal: { status: "completed" }, reviews: [{ accepted: true }, { attemptId: null }] });
    expect(run).toHaveBeenCalledOnce();
    expect(store.consumption.list()).toMatchObject([{ id: `call:${attemptId}`, origin: "goal_step", tokens: { total: 100 } }]);
    expect(service.listTasks()).toEqual([]);
  });

  it("pausa, repete só com a tentativa exata, cancela e replaneja", async () => {
    const id = approved();
    run.mockImplementationOnce(hanging).mockImplementationOnce(hanging);
    await call(`${id}/execution/start`, body(id));
    await vi.waitFor(() => { expect(run).toHaveBeenCalledOnce(); });
    expect(host.info().busy).toContain("meta em execução");
    await expect(host.backup()).rejects.toThrow("meta em execução");
    expect((await call(`${id}/execution/replan`, { expectedRevision: goals.get(id).revision, reason: "Mudar" })).status).toBe(409);
    expect((await call(`${id}/execution/pause`, { reason: "x" })).status).toBe(400);
    expect((await call(`${id}/execution/pause`, {})).status).toBe(200);
    await execution.executor.settled(id);
    const { next } = await view(id);
    expect(next).toMatchObject({ action: "retry" });
    const retryAttemptId = next!.action === "retry" ? next!.attemptId : "";
    expect((await call(`${id}/execution/resume`, body(id, { confirmResume: true, retryAttemptId }))).status).toBe(400);
    expect((await call(`${id}/execution/retry`, body(id, { confirmResume: true }))).status).toBe(400);
    expect((await call(`${id}/execution/retry`, body(id, { confirmResume: true, retryAttemptId: "outra" }))).status).toBe(409);
    expect((await call(`${id}/execution/retry`, body(id, { confirmResume: true, retryAttemptId }))).status).toBe(202);
    await vi.waitFor(() => { expect(run).toHaveBeenCalledTimes(2); });
    // The registration route also interrupts the turn, through `onChanged`.
    expect((await call(`${id}/cancel`, { expectedRevision: goals.get(id).revision })).status).toBe(200);
    await execution.executor.settled(id);
    expect(await view(id)).toMatchObject({ goal: { status: "cancelled", usage: { tokens: 60 } }, run: { status: "stopped" }, active: false });

    const other = approved();
    await send(other, "start");
    expect((await call<Goal>(`${other}/execution/replan`, { expectedRevision: goals.get(other).revision, reason: "Mudar" })).body).toMatchObject({ status: "planning", approval: null });
    const last = approved();
    expect((await call<GoalRunView>(`${last}/execution/cancel`, { reason: "Desisti" })).body.goal.status).toBe("cancelled");
  });

  it("recusa endereços, métodos e campos desconhecidos e não mostra erros internos", async () => {
    const id = approved();
    expect((await call(`${id}/execution/start`)).status).toBe(404);
    expect((await call(`${id}/execution`, {})).status).toBe(404);
    expect((await call(`${id}/execution/run`, body(id))).status).toBe(404);
    expect((await call("ausente/execution")).status).toBe(404);
    expect((await call("ausente/execution/events")).status).toBe(404);
    expect((await call(`${id}/execution/start`, body(id, { extra: true }))).status).toBe(400);
    expect((await call(`${id}/execution/start`, body(id, { confirmExternal: false }))).status).toBe(400);
    vi.spyOn(execution.controls, "view").mockImplementation(() => { throw new Error(`falhou em ${home}`); });
    const failed = await call(`${id}/execution`);
    expect(failed.status).toBe(500);
    expect(failed.body.error).not.toContain(home);
    const bare = await listen(createControlRoomApi({ service, goals }));
    expect((await fetch(`${bare}/${id}/execution`)).status).toBe(400);
    expect(run).not.toHaveBeenCalled();
  });

  it("envia só a memória escolhida neste início e recusa a que não está aprovada", async () => {
    const at = new Date().toISOString();
    const memory = (id: string, status: "approved" | "pending") => ({ id, projectId: project.id, areaId: null, kind: "decision" as const, text: `Texto ${id}`, status, version: 1, createdAt: at, updatedAt: at,
      sources: [{ conversationId: "c", coordinationId: "k", runId: "r", revision: 1, subtaskId: "s", title: "t", files: [] }] });
    store.createProjectMemories([memory("m1", "approved"), memory("m2", "approved"), memory("m3", "pending")]);
    const id = approved();
    const chosen = (item: object) => body(id, { memories: [{ stepId: "a", id: "m1", version: 1, ...item }] });
    expect((await call(`${id}/execution/start`, chosen({ id: "m3" }))).status).toBe(409);
    expect((await call(`${id}/execution/start`, chosen({ version: 2 }))).status).toBe(409);
    expect((await call(`${id}/execution/start`, chosen({ stepId: "outra" }))).status).toBe(400);
    expect(goals.get(id).status).toBe("ready");
    run.mockResolvedValueOnce(answer({ status: "error", response: "", usage: { total: 10 } }));
    expect((await call(`${id}/execution/start`, chosen({}))).status).toBe(202);
    await execution.executor.settled(id);
    expect(run.mock.calls[0]![0].prompt).toContain("Texto m1");
    expect(run.mock.calls[0]![0].prompt).not.toContain("Texto m2");
    const { next } = await view(id);
    await send(id, "retry", { confirmResume: true, retryAttemptId: next!.action === "retry" ? next!.attemptId : null });
    expect(run.mock.calls[1]![0].prompt).not.toContain("Texto m1");
  });
});

describe("eventos da execução", () => {
  it("segue ao vivo pela pausa e pela retomada, termina com a meta e não leva a resposta", async () => {
    const id = approved();
    const stream = await follow(id);
    await send(id, "start");
    await vi.waitFor(() => { expect(stream.kinds()).toEqual(["run_started", "step_sending", "step_answered", "verification_pending", "run_ended"]); });
    await accept(id);
    await send(id, "resume", { confirmResume: true });
    await accept(id);
    await send(id, "resume", { confirmResume: true });
    await stream.done;
    expect(stream.kinds().at(-1)).toBe("run_ended");
    expect(stream.events.map(({ sequence }) => sequence)).toEqual(stream.events.map((_event, index) => index + 1));
    expect(stream.events[0]!.id).toBe(`${id}:1`);
    for (const secret of ["ACHADO_DO_AGENTE", "conta@", home]) expect(stream.raw()).not.toContain(secret);

    const total = stream.events.length;
    const replay = await follow(id);
    await replay.done;
    expect(replay.events).toEqual(stream.events);
    const resumed = await follow(id, 3);
    await resumed.done;
    expect(resumed.events.map(({ sequence }) => sequence)).toEqual(Array.from({ length: total - 3 }, (_item, index) => index + 4));
    const refused = await fetch(`${base}/${id}/execution/events`, { headers: { "last-event-id": "outra:1" } });
    expect(refused.status).toBe(400);
  });

  it("deixa de acompanhar quando o cliente sai, e um ouvinte com defeito não afeta a gravação", async () => {
    const id = approved();
    const follows = vi.spyOn(GoalRunFeed.prototype, "follow");
    const stream = await follow(id);
    const feed = follows.mock.contexts[0] as GoalRunFeed;
    expect(feed.followers(id)).toBe(1);
    stream.stop();
    await stream.done;
    await vi.waitFor(() => { expect(feed.followers(id)).toBe(0); });
    const stop = feed.follow(id, () => { throw new Error("defeito"); });
    await send(id, "start");
    stop();
    expect((await view(id)).attempts).toMatchObject([{ state: "verifying" }]);
  });
});

describe("operação do host (10.3.8)", () => {
  it("o encerramento interrompe o turno, grava o consumo e a reabertura não reenvia", async () => {
    const id = approved();
    run.mockImplementationOnce(hanging);
    await call(`${id}/execution/start`, body(id));
    await vi.waitFor(() => { expect(run).toHaveBeenCalledOnce(); });
    await halt();
    expect(run.mock.calls[0]![0].signal!.aborted).toBe(true);
    expect(await boot()).toBe(0);
    expect(await view(id)).toMatchObject({ goal: { status: "paused", usage: { tokens: 30 } }, run: { status: "paused" }, attempts: [{ state: "interrupted", tokens: 30 }], next: { action: "retry" } });
    expect(run).toHaveBeenCalledOnce();
  });

  it("uma queda no envio é recuperada antes de escutar, e o cliente retoma os eventos", async () => {
    const id = approved();
    const { requestId, ...versions } = body(id);
    const check = () => {};
    // What a killed host leaves: the attempt was reserved, and no result was recorded.
    store.goalRuns.startGoalRun({ id: requestId, goalId: id, expectedRevision: versions.expectedRevision, planVersion: 1, definitionVersion: 1, now: new Date() }, check);
    store.goalRuns.beginGoalStep({ runId: requestId, stepId: "a", provider, model: "small", expectedRevision: goals.get(id).revision, now: new Date() }, check);
    await halt();
    expect(await boot()).toBe(1);
    const stream = await follow(id, 2);
    await vi.waitFor(() => { expect(stream.kinds()).toEqual(["step_interrupted", "run_ended"]); });
    stream.stop();
    await stream.done;
    const { goal, next, attempts } = await view(id);
    expect(goal).toMatchObject({ status: "paused", usage: { tokensComplete: false, attempts: 1 } });
    expect(next).toMatchObject({ action: "replan" });
    expect((await call(`${id}/execution/retry`, body(id, { confirmResume: true, retryAttemptId: attempts[0]!.id }))).status).toBe(409);
    expect(run).not.toHaveBeenCalled();
  });

  it("a resposta se perde no reinício, e a verificação continua sem novo envio", async () => {
    const id = approved();
    await send(id, "start");
    await halt();
    expect(await boot()).toBe(0);
    const { attempts } = await view(id);
    expect((await call<GoalAnswerView>(`${id}/execution/answers/${attempts[0]!.id}`)).body).toMatchObject({ state: "unavailable", text: null });
    await accept(id);
    await send(id, "resume", { confirmResume: true });
    expect((await view(id)).attempts).toMatchObject([{ state: "completed" }]);
    expect(run).toHaveBeenCalledOnce();
  });
});
