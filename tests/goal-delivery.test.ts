import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { chmod, mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import type { Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { runGit } from "../src/adapters/git-runner.js";
import { createGoalExecution, type GoalExecution } from "../src/control-room/goal-execution.js";
import { LocalGoalPlanService } from "../src/control-room/goal-plans.js";
import { LocalGoalService } from "../src/control-room/goals.js";
import { createControlRoomApi } from "../src/control-room/local-api.js";
import { ProjectAreas } from "../src/control-room/project-areas.js";
import { taskKinds, type AgentAdapter, type AgentRunRequest } from "../src/core/contracts.js";
import { ControlRoomService } from "../src/core/control-room-service.js";
import type { LocalProject } from "../src/core/control-room.js";
import { GitWorktreeProvisioner } from "../src/core/git-worktree-provisioner.js";
import type { GoalDeliveryPreview } from "../src/core/goal-delivery-types.js";
import { ProviderRegistry } from "../src/core/provider-registry.js";
import { SqliteControlRoomStore } from "../src/persistence/sqlite-control-room-store.js";
import { descriptorOf } from "./helpers.js";

/** Everything is disposable: the repository, its `origin` (a bare folder) and the agent, which is simulated. */
let home: string;
let repository: string;
let origin: string;
let store: SqliteControlRoomStore;
let service: ControlRoomService;
let goals: LocalGoalService;
let plans: LocalGoalPlanService;
let execution: GoalExecution;
let project: LocalProject;
let areaId: string;
let written: Record<string, string>;
let clock: number;
const servers: Server[] = [];

async function write(request: AgentRunRequest, path: string, content: string): Promise<void> {
  const target = join(request.cwd, path);
  const item = { toolCallId: randomUUID(), path: target };
  request.assertAreaScope!();
  const refused = request.guardWrite!(item, "check") ?? request.guardWrite!(item, "approve");
  if (refused) throw new Error(refused);
  await writeFile(target, content);
}

beforeEach(async () => {
  home = await realpath(await mkdtemp(join(tmpdir(), "eleazar-meta-entrega-")));
  repository = join(home, "repo");
  origin = join(home, "origin.git");
  clock = 0;
  // Relative to the folder of the Area, where the agent works.
  written = { "novo.ts": "export const novo = 1;\n", "guia.md": "# Guia\n" };
  await mkdir(join(repository, "src"), { recursive: true });
  await mkdir(origin);
  await writeFile(join(repository, "src", "app.ts"), "antes\n");
  await runGit(origin, ["init", "--quiet", "--bare"]);
  await runGit(repository, ["init", "--quiet", "-b", "main"]);
  for (const [name, value] of [["user.name", "Teste"], ["user.email", "teste@example.invalid"], ["commit.gpgsign", "false"], ["core.autocrlf", "false"], ["core.hooksPath", join(repository, ".git", "hooks")]] as const) {
    await runGit(repository, ["config", name, value]);
  }
  await runGit(repository, ["add", "."]);
  await runGit(repository, ["commit", "--quiet", "-m", "inicio"]);
  await runGit(repository, ["remote", "add", "origin", origin]);
  await runGit(repository, ["push", "--quiet", "origin", "main"]);

  store = new SqliteControlRoomStore(join(home, "dados", "control-room.sqlite"));
  service = new ControlRoomService(store);
  project = service.registerProject({ name: "Repo", path: repository });
  areaId = new ProjectAreas(service).create(project.id, project.directories[0]!.id, "src", "Código").id;
  store.saveAutonomy(project.id, { profile: "automatic", rules: {}, paths: [] });
  const adapter: AgentAdapter = {
    provider: "claude", supportedTasks: new Set(taskKinds),
    run: async (request) => {
      for (const [path, content] of Object.entries(written)) await write(request, path, content);
      return { provider: "claude", status: "success", response: "Feito", durationMs: 5, usage: { total: 100 } };
    },
    health: async () => ({ provider: "claude", available: true, authenticated: true, detail: "teste" }),
    verify: async () => ({ provider: "claude", connected: true, authenticated: true, detail: "teste", models: [{ id: "small", name: "Small" }], defaultModel: "small", checkedAt: new Date().toISOString() })
  };
  const registry = new ProviderRegistry([{ descriptor: descriptorOf("claude"), adapter }]);
  const options = { store: store.goals, service, providers: () => ["claude"] };
  goals = new LocalGoalService(options);
  plans = new LocalGoalPlanService({ ...options, goals });
  execution = createGoalExecution({ goals, plans, store: store.goals, runs: store.goalRuns, service, registry, consumption: store.consumption, quota: () => null, now: () => new Date(Date.now() + clock),
    routing: { previewRouting: async () => { throw new Error("não usado"); } },
    isolation: { store: store.goalWorktrees, git: runGit, provisioner: new GitWorktreeProvisioner(join(home, "dados", "goal-worktrees"), runGit) } });
});
afterEach(async () => {
  for (const server of servers.splice(0)) await new Promise<void>((resolve) => { server.close(() => { resolve(); }); server.closeAllConnections(); });
  await execution.executor.closeAll();
  store.close();
  await rm(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

function approved(): string {
  const draft = goals.create({ title: "Criar módulo", objective: "Criar o módulo e o guia", projectId: project.id, areaIds: [areaId], priority: "normal",
    criteria: [{ id: "novo", description: "Arquivo criado", kind: "file", directoryId: null, path: "src/novo.ts", expectation: "exists" }],
    limits: { deadline: new Date(Date.now() + 86_400_000).toISOString(), maxTokens: 10_000, maxAttempts: 10, maxStepsWithoutProgress: 3 },
    allowedProviders: ["claude"], routingStrategy: "balanced", autonomyProfile: "automatic", permissions: { preset: "development" } });
  const { revision } = plans.move(draft.id, "planning", { expectedRevision: draft.revision });
  const view = plans.save(draft.id, { expectedRevision: revision, previousVersion: null, plan: { summary: "Resumo", steps: [{
    id: "a", title: "Escrever módulo", description: "Descrição", instructions: "Escrever", projectId: project.id, areaIds: [areaId], dependsOn: [], goalCriterionIds: ["novo"], criteria: [],
    suggested: { provider: "claude", model: "small" }, estimates: { tokens: null, durationMinutes: null }, limits: { maxTokens: 1_000, maxDurationMinutes: 60, maxAttempts: 2 },
    permissions: { create: true, edit: true, targets: [{ areaId, directoryId: null, path: "." }] }, priority: "normal" }] } });
  plans.decide(draft.id, { expectedRevision: view.goal.revision, planVersion: 1, definitionVersion: 1, decision: "approved" });
  return draft.id;
}
async function completed(): Promise<string> {
  const id = approved();
  execution.executor.start(id, { requestId: randomUUID(), expectedRevision: goals.get(id).revision, planVersion: 1, definitionVersion: 1, confirmExternal: true });
  await execution.executor.settled(id);
  expect(goals.get(id)).toMatchObject({ status: "completed" });
  return id;
}
const worktreeOf = (id: string) => store.goalWorktrees.listGoalWorktrees(id)[0]!;
const target = (id: string) => ({ directoryId: worktreeOf(id).directoryId, expectedRevision: goals.get(id).revision });
const commitOf = (id: string, files: string[]) => execution.delivery.preview(id, { ...target(id), kind: "commit", files, title: "✨ feat: Cria módulo", body: "Detalhe" });
const approve = ({ id, goalId, kind, fingerprint }: GoalDeliveryPreview) => execution.delivery.confirm(goalId, { previewId: id, kind, fingerprint, confirm: true });
const headOf = async (path: string) => (await runGit(path, ["rev-parse", "HEAD"])).trim();
const remoteRefs = async () => (await runGit(origin, ["for-each-ref", "--format=%(refname)"])).trim().split(/\r?\n/);

describe("entrega da meta", () => {
  it("encerrar não entrega nada, e o relatório reúne conferência, consumo e arquivos", async () => {
    const id = await completed();
    const { path, baseCommit, branch } = worktreeOf(id);
    expect(await headOf(path)).toBe(baseCommit);
    expect(await remoteRefs()).toEqual(["refs/heads/main"]);
    const report = await execution.delivery.report(id);
    expect(report).toMatchObject({ ready: true, blockers: [], pending: [], progress: { completed: 1, total: 1 }, duration: { agentMs: 5, complete: true }, usage: { tokens: 100, attempts: 1 },
      criteria: [{ criterionId: "novo", state: "met", current: { kind: "file", exists: true } }], evidence: [{ stepId: "a", state: "completed", tokens: 100 }] });
    const [worktree] = report.worktrees;
    expect(worktree).toMatchObject({ branch, path, issue: null, changedSinceGoal: false, commits: [], committed: [], pullRequest: { title: "Criar módulo", url: null } });
    expect(worktree!.pending.map((file) => [file.path, file.kind]).sort()).toEqual([["src/guia.md", "added"], ["src/novo.ts", "added"]]);
    expect(worktree!.message.title).toContain("feat: Criar módulo");
    expect(worktree!.message.body).toContain("- Escrever módulo");
    expect((await execution.delivery.diff(id, worktree!.directoryId, "src/novo.ts", "pending")).diff).toContain("+export const novo = 1;");
    expect(execution.delivery.attention()).toMatchObject([{ goalId: id, reason: "delivery" }]);
    goals.archive(id, goals.get(id).revision);
    expect(execution.delivery.attention()).toEqual([]);
    expect(existsSync(path)).toBe(true);
  });

  it("faz commit só da seleção aprovada, uma vez, e nunca na pasta original", async () => {
    const id = await completed();
    const { path, branch, baseCommit } = worktreeOf(id);
    const preview = await commitOf(id, ["src/novo.ts"]);
    expect(preview).toMatchObject({ head: baseCommit, tree: expect.stringMatching(/^[a-f0-9]{40}/), files: ["src/novo.ts"], leftOut: 1 });
    expect(await headOf(path)).toBe(baseCommit);
    await expect(execution.delivery.confirm(id, { previewId: preview.id, kind: "commit", fingerprint: preview.fingerprint })).rejects.toMatchObject({ statusCode: 400 });
    await expect(approve({ ...preview, fingerprint: "0".repeat(64) })).rejects.toMatchObject({ statusCode: 409 });
    await expect(approve({ ...preview, kind: "push" })).rejects.toMatchObject({ statusCode: 409 });
    const { commit } = await approve(preview);
    expect(await headOf(path)).toBe(commit);
    expect((await runGit(path, ["rev-parse", "HEAD^{tree}"])).trim()).toBe(preview.tree);
    expect(await headOf(repository)).toBe(baseCommit);
    expect(await remoteRefs()).not.toContain(`refs/heads/${branch}`);
    await expect(approve(preview)).rejects.toMatchObject({ statusCode: 409 });
    expect((await execution.delivery.report(id)).worktrees[0]).toMatchObject({ pending: [{ path: "src/guia.md" }], committed: [{ path: "src/novo.ts" }], commits: [{ hash: commit }], changedSinceGoal: true });
  });

  it("recusa a aprovação quando o conteúdo ou o tempo mudou", async () => {
    const id = await completed();
    const { path, baseCommit } = worktreeOf(id);
    const changed = await commitOf(id, ["src/novo.ts"]);
    await writeFile(join(path, "src/novo.ts"), "outro\n");
    await expect(approve(changed)).rejects.toMatchObject({ statusCode: 409 });
    const late = await commitOf(id, ["src/novo.ts"]);
    clock = 6 * 60_000;
    await expect(approve(late)).rejects.toMatchObject({ statusCode: 409 });
    clock = 0;
    const replaced = await commitOf(id, ["src/novo.ts"]);
    await commitOf(id, ["src/guia.md"]);
    await expect(approve(replaced)).rejects.toMatchObject({ statusCode: 409 });
    expect(await headOf(path)).toBe(baseCommit);
  });

  it("não entrega segredo, caminho reservado, hook ativo nem critério perdido", async () => {
    const id = await completed();
    const { path, baseCommit } = worktreeOf(id);
    await writeFile(join(path, "src/.env.local"), "A=1\n");
    await writeFile(join(path, "src/config.ts"), `const token = "${"x".repeat(24)}";\n`);
    await expect(commitOf(id, ["src/.env.local"])).rejects.toThrow("reservado");
    await expect(commitOf(id, ["src/config.ts"])).rejects.toThrow("segredo");
    await expect(execution.delivery.diff(id, worktreeOf(id).directoryId, "src/config.ts", "pending")).rejects.toThrow("segredo");
    await writeFile(join(path, "fora.ts"), "fora\n");
    await expect(commitOf(id, ["fora.ts"])).rejects.toThrow("Fora das Áreas");
    await expect(commitOf(id, ["../fora.ts"])).rejects.toMatchObject({ statusCode: 409 });
    const hook = join(repository, ".git", "hooks", "pre-commit");
    await mkdir(join(repository, ".git", "hooks"), { recursive: true });
    await writeFile(hook, "#!/bin/sh\nexit 0\n");
    await chmod(hook, 0o755);
    await expect(commitOf(id, ["src/novo.ts"])).rejects.toThrow("hooks");
    await rm(hook);
    await rm(join(path, "src/novo.ts"));
    expect(await execution.delivery.report(id)).toMatchObject({ ready: false, criteria: [{ state: "unmet" }] });
    await expect(commitOf(id, ["src/guia.md"])).rejects.toThrow("conferência final");
    expect(await headOf(path)).toBe(baseCommit);
  });

  it("envia exatamente o commit aprovado para o origin descartável", async () => {
    const id = await completed();
    const { branch } = worktreeOf(id);
    await expect(execution.delivery.preview(id, { ...target(id), kind: "push" })).rejects.toThrow("Não há commit");
    const { commit } = await approve(await commitOf(id, ["src/novo.ts", "src/guia.md"]));
    const preview = await execution.delivery.preview(id, { ...target(id), kind: "push" });
    expect(preview).toMatchObject({ head: commit, newBranch: true, commits: [{ hash: commit }], leftOut: 0 });
    expect(await remoteRefs()).toEqual(["refs/heads/main"]);
    await approve(preview);
    expect((await runGit(origin, ["rev-parse", `refs/heads/${branch}`])).trim()).toBe(commit);
    expect((await runGit(origin, ["rev-parse", "refs/heads/main"])).trim()).toBe(worktreeOf(id).baseCommit);
  });

  it("não envia junto commits locais que o operador não publicou", async () => {
    await writeFile(join(repository, "src", "app.ts"), "local\n");
    await runGit(repository, ["commit", "--quiet", "-am", "só local"]);
    const id = await completed();
    await approve(await commitOf(id, ["src/novo.ts"]));
    await expect(execution.delivery.preview(id, { ...target(id), kind: "push" })).rejects.toThrow("não constam no origin");
    expect(await remoteRefs()).toEqual(["refs/heads/main"]);
  });

  it("a API separa leitura, prévia e aprovação, e recusa meta não concluída", async () => {
    const server = createControlRoomApi({ service, goals, goalPlans: plans, goalExecution: execution });
    servers.push(server);
    await new Promise<void>((resolve) => { server.listen(0, "127.0.0.1", resolve); });
    const base = `http://127.0.0.1:${(server.address() as { port: number }).port}/api/control-room/goals`;
    const post = (path: string, body: object) => fetch(`${base}${path}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
    const open = approved();
    expect(await (await fetch(`${base}/${open}/delivery`)).json()).toMatchObject({ ready: false, worktrees: [] });
    expect((await post(`/${open}/delivery/preview`, { directoryId: project.directories[0]!.id, expectedRevision: goals.get(open).revision, kind: "push" })).status).toBe(409);
    const id = await completed();
    expect(await (await fetch(`${base}/delivery/attention`)).json()).toMatchObject([{ goalId: id }]);
    expect((await fetch(`${base}/${id}/delivery/diff?directoryId=x`)).status).toBe(400);
    const answer = await post(`/${id}/delivery/preview`, { ...target(id), kind: "commit", files: ["src/novo.ts"], title: "Cria módulo", body: "" });
    expect(answer.status).toBe(201);
    const preview = await answer.json() as GoalDeliveryPreview;
    const result = await post(`/${id}/delivery/confirm`, { previewId: preview.id, kind: "commit", fingerprint: preview.fingerprint, confirm: true });
    expect(result.status).toBe(200);
    expect(await result.json()).toMatchObject({ kind: "commit", commit: await headOf(worktreeOf(id).path) });
  });
});
