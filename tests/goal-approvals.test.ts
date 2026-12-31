import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import type { Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { claudeProposedChange } from "../src/adapters/claude-edit-policy.js";
import { runGit } from "../src/adapters/git-runner.js";
import { createGoalExecution, type GoalExecution } from "../src/control-room/goal-execution.js";
import { LocalGoalPlanService } from "../src/control-room/goal-plans.js";
import { LocalGoalService } from "../src/control-room/goals.js";
import { createControlRoomApi } from "../src/control-room/local-api.js";
import { ProjectAreas } from "../src/control-room/project-areas.js";
import { taskKinds, type AgentAdapter, type AgentProposedChange, type AgentRunRequest, type AgentRunResult } from "../src/core/contracts.js";
import { ControlRoomService } from "../src/core/control-room-service.js";
import type { LocalProject } from "../src/core/control-room.js";
import { GitWorktreeProvisioner } from "../src/core/git-worktree-provisioner.js";
import type { GoalApprovalView } from "../src/core/goal-approval-types.js";
import { ProviderRegistry } from "../src/core/provider-registry.js";
import { SqliteControlRoomStore } from "../src/persistence/sqlite-control-room-store.js";
import { descriptorOf } from "./helpers.js";

let home: string;
let store: SqliteControlRoomStore;
let service: ControlRoomService;
let goals: LocalGoalService;
let plans: LocalGoalPlanService;
let execution: GoalExecution;
let project: LocalProject;
let areaId: string;
let server: Server;
let base: string;
/** Milliseconds the simulated clock is ahead. */
let ahead: number;
/** The simulated agent. No provider is ever started. */
let run: ReturnType<typeof vi.fn<(request: AgentRunRequest) => Promise<AgentRunResult>>>;

const answer = (): AgentRunResult => ({ provider: "claude", status: "success", response: "Feito", durationMs: 5, usage: { total: 100 } });
const proposed: AgentProposedChange = { digest: "d".repeat(64), before: null, after: "CONTEUDO_PROPOSTO", replaceAll: false };

beforeEach(async () => {
  ahead = 0;
  home = await realpath(await mkdtemp(join(tmpdir(), "eleazar-aprovacoes-")));
  const repository = join(home, "repo");
  await mkdir(join(repository, "src"), { recursive: true });
  await writeFile(join(repository, "src", "app.ts"), "antes\n");
  await runGit(repository, ["init", "--quiet"]);
  await runGit(repository, ["add", "."]);
  await runGit(repository, ["-c", "user.name=Teste", "-c", "user.email=teste@example.invalid", "-c", "commit.gpgsign=false", "commit", "--quiet", "-m", "inicio"]);
  store = new SqliteControlRoomStore(join(home, "dados", "control-room.sqlite"));
  service = new ControlRoomService(store);
  project = service.registerProject({ name: "Repo", path: repository });
  areaId = new ProjectAreas(service).create(project.id, project.directories[0]!.id, "src", "Código").id;
  store.saveAutonomy(project.id, { profile: "automatic", rules: {}, paths: [] });
  run = vi.fn<(request: AgentRunRequest) => Promise<AgentRunResult>>(async () => answer());
  const adapter: AgentAdapter = { provider: "claude", supportedTasks: new Set(taskKinds), run: (request) => run(request),
    health: async () => ({ provider: "claude", available: true, authenticated: true, detail: "teste" }),
    verify: async () => ({ provider: "claude", connected: true, authenticated: true, detail: "teste", models: [{ id: "small", name: "Small" }], defaultModel: "small", checkedAt: new Date().toISOString() }) };
  const registry = new ProviderRegistry([{ descriptor: descriptorOf("claude"), adapter }]);
  const options = { store: store.goals, service, providers: () => ["claude"] };
  goals = new LocalGoalService({ ...options, onChanged: (id) => { execution.executor.pause(id); } });
  plans = new LocalGoalPlanService({ ...options, goals });
  execution = createGoalExecution({ goals, plans, store: store.goals, runs: store.goalRuns, service, registry, consumption: store.consumption,
    quota: () => ({ usedPercent: 10, source: "budget" }), routing: { previewRouting: async () => { throw new Error("não usado"); } },
    approvals: "operator", tickMs: 5, now: () => new Date(Date.now() + ahead),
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

function approved(preset: "supervised" | "night" = "supervised"): string {
  const draft = goals.create({ title: "Criar módulo", objective: "Objetivo", projectId: project.id, areaIds: [areaId], priority: "normal",
    criteria: [{ id: "novo", description: "Arquivo criado", kind: "file", directoryId: null, path: "src/novo.ts", expectation: "exists" }],
    limits: { deadline: new Date(Date.now() + 3 * 86_400_000).toISOString(), maxTokens: 10_000, maxAttempts: 10, maxStepsWithoutProgress: 3 },
    allowedProviders: ["claude"], routingStrategy: "balanced", autonomyProfile: "automatic", permissions: { preset } });
  const { revision } = plans.move(draft.id, "planning", { expectedRevision: draft.revision });
  const view = plans.save(draft.id, { expectedRevision: revision, previousVersion: null, plan: { summary: "Resumo", steps: [{
    id: "a", title: "Etapa a", description: "Descrição", instructions: "Fazer a", projectId: project.id, areaIds: [areaId], dependsOn: [], goalCriterionIds: ["novo"], criteria: [],
    suggested: { provider: "claude", model: "small" }, estimates: { tokens: null, durationMinutes: null }, limits: { maxTokens: 1_000, maxDurationMinutes: 60, maxAttempts: 2 },
    permissions: { create: true, edit: true, targets: [{ areaId, directoryId: null, path: "." }] }, priority: "normal" }] } });
  plans.decide(draft.id, { expectedRevision: view.goal.revision, planVersion: 1, definitionVersion: 1, decision: "approved" });
  return draft.id;
}
const body = (id: string) => ({ requestId: randomUUID(), expectedRevision: goals.get(id).revision, planVersion: 1, definitionVersion: 1, confirmExternal: true });
const start = (id: string) => execution.executor.start(id, body(id));

/** Behaves like the ACP client: asks, and writes only what was granted. */
async function write(request: AgentRunRequest, path: string, toolCallId: string = randomUUID()): Promise<string | null> {
  const target = join(request.cwd, path);
  const choice = await request.onWriteReview!({ sessionId: "s", toolCallId, title: "Criar arquivo", toolKind: "edit", locations: [target], change: proposed,
    options: [{ id: "once", name: "Permitir", kind: "allow_once" }, { id: "no", name: "Recusar", kind: "reject_once" }] });
  if (choice === "once" && request.guardWrite!({ toolCallId, path: target }, "approve") === null) await writeFile(target, proposed.after);
  return choice ?? null;
}
async function call<T = { error: string }>(path: string, sent?: unknown): Promise<{ status: number; body: T }> {
  const response = await fetch(`${base}/${path}`, sent === undefined ? {} : { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(sent) });
  return { status: response.status, body: await response.json() as T };
}
async function pending(id: string): Promise<GoalApprovalView> {
  return vi.waitFor(async () => {
    const found = (await call<GoalApprovalView[]>(`${id}/execution/approvals`)).body.find(({ outcome }) => outcome === null);
    expect(found).toBeDefined();
    return found!;
  });
}
const choose = (id: string, { id: approvalId, fingerprint }: GoalApprovalView, decision: string, change: object = {}) =>
  call<GoalApprovalView>(`${id}/execution/approvals/${approvalId}`, { requestId: randomUUID(), fingerprint, decision, ...change });
const outcomes = (id: string) => store.goalRuns.listGoalApprovals(id).map(({ outcome }) => outcome);
const created = (id: string) => existsSync(join(store.goalWorktrees.listGoalWorktrees(id)[0]!.path, "src", "novo.ts"));

describe("aprovação de uma ação", () => {
  it("mostra o conteúdo, exige a ação exata, permite uma vez e repete a mesma resposta", async () => {
    let choice: string | null = null;
    run.mockImplementationOnce(async (request) => { choice = await write(request, "novo.ts"); return answer(); });
    const id = approved();
    start(id);
    const asked = await pending(id);
    expect(asked).toMatchObject({ goalId: id, stepId: "a", action: "create", path: "novo.ts", planVersion: 1, goalRevision: goals.get(id).revision, contentDigest: proposed.digest,
      change: { state: "available", after: "CONTEUDO_PROPOSTO", truncated: false } });
    expect(execution.controls.view(id).approvals).toMatchObject([{ id: asked.id, outcome: null }]);
    // Only the list of approvals shows the content, and only while the action waits.
    expect(JSON.stringify((await call<object>(`${id}/execution`)).body)).not.toContain("CONTEUDO_PROPOSTO");
    expect((await choose(id, asked, "allow_once", { fingerprint: "0".repeat(64) })).status).toBe(409);
    expect((await choose(id, asked, "allow_always")).status).toBe(400);
    expect((await call(`${id}/execution/approvals/ausente`, { requestId: randomUUID(), fingerprint: asked.fingerprint, decision: "deny" })).status).toBe(404);
    expect(outcomes(id)).toEqual([null]);

    const requestId = randomUUID();
    expect(await choose(id, asked, "allow_once", { requestId })).toMatchObject({ status: 200, body: { outcome: "allow_once", change: { state: "unavailable" } } });
    expect((await choose(id, asked, "allow_once", { requestId })).status).toBe(200);
    expect((await choose(id, asked, "deny", { requestId })).status).toBe(409);
    expect((await choose(id, asked, "allow_once")).status).toBe(409);
    await execution.executor.settled(id);
    expect(choice).toBe("once");
    expect(goals.get(id).status).toBe("completed");
    expect(created(id)).toBe(true);
    // Neither the records nor the events carry the content, and the events do not carry the path.
    expect(JSON.stringify(store.goalRuns.listGoalApprovals(id))).not.toContain("CONTEUDO_PROPOSTO");
    const events = store.goalRuns.listGoalRunEvents(id);
    expect(events.map(({ type }) => type)).toEqual(["run_started", "step_sending", "approval_requested", "approval_closed", "step_answered", "step_completed", "run_ended"]);
    expect(JSON.stringify(events)).not.toContain("novo.ts");
    expect(JSON.stringify((await call<object>(`${id}/execution/approvals`)).body)).not.toContain("CONTEUDO_PROPOSTO");
  });

  it("recusa sem registrar um pedido cujo identificador parece um segredo", async () => {
    let choice: string | null = "nenhuma";
    run.mockImplementationOnce(async (request) => { choice = await write(request, "novo.ts", `ghp_${"a".repeat(24)}`); return answer(); });
    const id = approved();
    start(id);
    await execution.executor.settled(id);
    expect(choice).toBeNull();
    expect(outcomes(id)).toEqual([]);
    expect(created(id)).toBe(false);
  });

  it("negar recusa só aquela ação, e pausar interrompe a meta com o motivo", async () => {
    const choices: Array<string | null> = [];
    run.mockImplementationOnce(async (request) => { choices.push(await write(request, "novo.ts"), await write(request, "novo.ts")); return answer(); });
    const id = approved();
    start(id);
    const first = await pending(id);
    expect((await choose(id, first, "deny")).status).toBe(200);
    const second = await pending(id);
    expect(second.id).not.toBe(first.id);
    expect((await choose(id, second, "pause", { reason: "Quero revisar o plano" })).status).toBe(200);
    await execution.executor.settled(id);
    expect(choices).toEqual([null, null]);
    expect(outcomes(id)).toEqual(["deny", "pause"]);
    expect(goals.get(id)).toMatchObject({ status: "paused", statusReason: "Quero revisar o plano" });
    expect(created(id)).toBe(false);
  });

  it("vence pelo relógio, pausa e não aceita uma resposta atrasada", async () => {
    run.mockImplementationOnce(async (request) => { await write(request, "novo.ts"); return answer(); });
    const id = approved();
    start(id);
    const asked = await pending(id);
    ahead = 11 * 60_000;
    await execution.executor.settled(id);
    expect(outcomes(id)).toEqual(["expired"]);
    expect(goals.get(id)).toMatchObject({ status: "paused", statusReason: expect.stringContaining("prazo para decidir") });
    expect((await choose(id, asked, "allow_once")).status).toBe(409);
    expect(created(id)).toBe(false);
  });

  it("cancelar a meta ou terminar o turno encerra o pedido", async () => {
    run.mockImplementationOnce(async (request) => { await write(request, "novo.ts"); return answer(); });
    const cancelled = approved();
    start(cancelled);
    const asked = await pending(cancelled);
    execution.controls.cancel(cancelled, {});
    await execution.executor.settled(cancelled);
    expect(outcomes(cancelled)).toEqual(["cancelled"]);
    expect((await choose(cancelled, asked, "allow_once")).status).toBe(409);

    let late: Promise<string | null> | undefined;
    run.mockImplementationOnce(async (request) => { late = write(request, "novo.ts"); return answer(); });
    const ended = approved();
    start(ended);
    await execution.executor.settled(ended);
    expect(await late).toBeNull();
    expect(outcomes(ended)).toEqual(["cancelled"]);
  });

  it("confere a política de novo depois da espera", async () => {
    let choice: string | null = "nenhuma";
    run.mockImplementationOnce(async (request) => { choice = await write(request, "novo.ts"); return answer(); });
    const id = approved();
    start(id);
    const asked = await pending(id);
    store.saveAutonomy(project.id, { profile: "advanced", rules: { create: "deny" }, paths: [] });
    await choose(id, asked, "allow_once");
    await execution.executor.settled(id);
    expect(choice).toBeNull();
    expect(created(id)).toBe(false);
  });

  it("um reinício encerra o que estava pendente, e a decisão antiga não vale", async () => {
    const id = approved();
    const { requestId, expectedRevision } = body(id);
    store.goalRuns.startGoalRun({ id: requestId, goalId: id, expectedRevision, planVersion: 1, definitionVersion: 1, now: new Date() }, () => {});
    const attempt = store.goalRuns.beginGoalStep({ runId: requestId, stepId: "a", provider: "claude", model: "small", expectedRevision: goals.get(id).revision, now: new Date() }, () => {});
    const request = { id: "pedido", goalId: id, runId: requestId, attemptId: attempt.id, stepId: "a", toolCallId: "t", action: "create" as const, path: "novo.ts", planVersion: 1, definitionVersion: 1,
      goalRevision: goals.get(id).revision, contentDigest: null, fingerprint: "a".repeat(64), requestedAt: new Date().toISOString(), expiresAt: new Date(Date.now() + 60_000).toISOString() };
    expect(() => store.goalRuns.requestGoalApproval({ ...request, goalRevision: request.goalRevision - 1 })).toThrow("mudou");
    store.goalRuns.requestGoalApproval(request);
    expect(() => store.goalRuns.requestGoalApproval({ ...request, id: "outro" })).toThrow();
    expect(execution.executor.recoverInterrupted()).toBe(1);
    expect(outcomes(id)).toEqual(["cancelled"]);
    expect((await call(`${id}/execution/approvals/pedido`, { requestId: randomUUID(), fingerprint: request.fingerprint, decision: "allow_once" })).status).toBe(409);
    expect(run).not.toHaveBeenCalled();
  });

  it("na Madrugada, uma ação que pede aprovação é registrada, recusada e pausa a meta", async () => {
    const day = 86_400_000;
    // 02:00 in São Paulo, whatever the time of the test.
    ahead = (5 * 3_600_000 - Date.now() % day + day) % day;
    let choice: string | null = "nenhuma";
    run.mockImplementationOnce(async (request) => { choice = await write(request, "app.ts"); return answer(); });
    const id = approved("night");
    start(id);
    await execution.executor.settled(id);
    expect(choice).toBeNull();
    expect(outcomes(id)).toEqual(["unavailable"]);
    expect(goals.get(id)).toMatchObject({ status: "paused", statusReason: expect.stringContaining("não tem quem aprove") });
    expect(execution.controls.view(id).night).toMatchObject({ unattended: false, summary: { status: "paused", attempts: { sent: 1 }, approvals: { allowed: 0, unavailable: 1 } } });
    expect(await readFile(join(store.goalWorktrees.listGoalWorktrees(id)[0]!.path, "src", "app.ts"), "utf8")).toContain("antes");
  });
});

it("o resumo do conteúdo muda com o texto e com o estado do arquivo", () => {
  const tool = (content: string) => ({ name: "Write", kind: "edit", rawInput: { file_path: "C:\\p\\a.ts", content } });
  const digest = claudeProposedChange(tool("um"), "create")!.digest;
  expect(claudeProposedChange(tool("um"), "create")).toMatchObject({ digest, before: null, after: "um" });
  expect(claudeProposedChange(tool("dois"), "create")!.digest).not.toBe(digest);
  expect(claudeProposedChange(tool("um"), "edit:1")!.digest).not.toBe(digest);
  expect(claudeProposedChange({ name: "Edit", kind: "edit", rawInput: { file_path: "a", old_string: "x", new_string: "y", replace_all: true } }, "edit:1")).toMatchObject({ before: "x", after: "y", replaceAll: true });
  expect(claudeProposedChange({ name: "Edit", kind: "edit", rawInput: { file_path: "a", new_string: "y" } }, "edit:1")).toBeNull();
});
