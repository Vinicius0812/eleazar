import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { link, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import type { Server } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { ClaudeAcpClient } from "../src/adapters/claude-acp.js";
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
import { goalCompatibility } from "../src/core/goal-compatibility.js";
import type { GoalActionApprovals, GoalActionRecord } from "../src/core/goal-isolation-types.js";
import type { GoalStepDefinition } from "../src/core/goal-plan-types.js";
import { ProviderRegistry } from "../src/core/provider-registry.js";
import { SqliteControlRoomStore } from "../src/persistence/sqlite-control-room-store.js";
import { descriptorOf } from "./helpers.js";

const ids = ["claude", "codex", "antigravity"];
let home: string;
let repository: string;
let store: SqliteControlRoomStore;
let service: ControlRoomService;
let goals: LocalGoalService;
let plans: LocalGoalPlanService;
let registry: ProviderRegistry;
let execution: GoalExecution;
let project: LocalProject;
let areaId: string;
let audited: GoalActionRecord[];
const servers: Server[] = [];
/** The simulated agent. No provider is ever started. */
let run: ReturnType<typeof vi.fn<(request: AgentRunRequest) => Promise<AgentRunResult>>>;

const answer = (change: Partial<AgentRunResult> = {}): AgentRunResult => ({ provider: "claude", status: "success", response: "Feito", durationMs: 5, usage: { total: 100 }, ...change });
function assemble(approvals?: GoalActionApprovals): GoalExecution {
  return createGoalExecution({ goals, plans, store: store.goals, runs: store.goalRuns, service, registry, consumption: store.consumption, quota: () => null,
    routing: { previewRouting: async () => { throw new Error("não usado"); } }, audit: (record) => { audited.push(record); }, ...(approvals ? { approvals } : {}),
    isolation: { store: store.goalWorktrees, git: runGit, provisioner: new GitWorktreeProvisioner(join(home, "dados", "goal-worktrees"), runGit) } });
}

beforeEach(async () => {
  home = await realpath(await mkdtemp(join(tmpdir(), "eleazar-meta-worktree-")));
  repository = join(home, "repo");
  await mkdir(join(repository, "src"), { recursive: true });
  await writeFile(join(repository, "guia.md"), "original\n");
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
  audited = [];
  registry = new ProviderRegistry(ids.map((provider) => {
    const adapter: AgentAdapter = { provider, supportedTasks: new Set(taskKinds), run: (request) => run(request),
      health: async () => ({ provider, available: true, authenticated: true, detail: "teste" }),
      verify: async () => ({ provider, connected: true, authenticated: true, detail: "teste", models: [{ id: "small", name: "Small" }], defaultModel: "small", checkedAt: new Date().toISOString() }) };
    return { descriptor: descriptorOf(provider), adapter };
  }));
  const options = { store: store.goals, service, providers: () => ids };
  goals = new LocalGoalService(options);
  plans = new LocalGoalPlanService({ ...options, goals });
  execution = assemble();
});
afterEach(async () => {
  for (const server of servers.splice(0)) await new Promise<void>((resolve) => { server.close(() => { resolve(); }); server.closeAllConnections(); });
  await execution.executor.closeAll();
  store.close();
  await rm(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

const step = (id: string, change: Partial<GoalStepDefinition> = {}): GoalStepDefinition => ({
  id, title: `Etapa ${id}`, description: "Descrição", instructions: `Fazer ${id}`, projectId: project.id, areaIds: [areaId], dependsOn: [], goalCriterionIds: ["novo"], criteria: [],
  suggested: { provider: "claude", model: "small" }, estimates: { tokens: null, durationMinutes: null }, limits: { maxTokens: 1_000, maxDurationMinutes: 60, maxAttempts: 2 },
  permissions: { create: true, edit: true, targets: [{ areaId, directoryId: null, path: "." }] }, priority: "normal", ...change
});
const only = (path: string) => ({ permissions: { create: true, edit: true, targets: [{ areaId, directoryId: null, path }] } });
function approved(steps: GoalStepDefinition[], change: object = {}): string {
  const draft = goals.create({ title: "Criar módulo", objective: "Objetivo", projectId: project.id, areaIds: [areaId], priority: "normal",
    criteria: [{ id: "novo", description: "Arquivo criado", kind: "file", directoryId: null, path: "src/novo.ts", expectation: "exists" }],
    limits: { deadline: new Date(Date.now() + 86_400_000).toISOString(), maxTokens: 10_000, maxAttempts: 10, maxStepsWithoutProgress: 3 },
    allowedProviders: ids, routingStrategy: "balanced", autonomyProfile: "automatic", permissions: { preset: "development" }, ...change });
  const { revision } = plans.move(draft.id, "planning", { expectedRevision: draft.revision });
  const view = plans.save(draft.id, { expectedRevision: revision, previousVersion: null, plan: { summary: "Resumo", steps } });
  plans.decide(draft.id, { expectedRevision: view.goal.revision, planVersion: 1, definitionVersion: 1, decision: "approved" });
  return draft.id;
}
async function start(id: string): Promise<void> {
  execution.executor.start(id, { requestId: randomUUID(), expectedRevision: goals.get(id).revision, planVersion: 1, definitionVersion: 1, confirmExternal: true });
  await execution.executor.settled(id);
}
/** Behaves like the ACP client: the scope, the guard, and only then the file. */
async function write(request: AgentRunRequest, path: string, content: string): Promise<string | null> {
  const target = join(request.cwd, path);
  const item = { toolCallId: randomUUID(), path: target };
  request.assertAreaScope!();
  const refused = request.guardWrite!(item, "check") ?? request.guardWrite!(item, "approve");
  if (!refused) await writeFile(target, content);
  return refused;
}
const worktreeOf = (id: string) => store.goalWorktrees.listGoalWorktrees(id)[0]!;
const attempts = (id: string) => store.goalRuns.listGoalStepAttempts(id);

describe("worktree da meta", () => {
  it("reúne as etapas em uma worktree com branch própria e não toca o checkout sujo", async () => {
    await writeFile(join(repository, "guia.md"), "rascunho do operador\n");
    await writeFile(join(repository, "src", "solto.ts"), "sem commit\n");
    const before = await runGit(repository, ["status", "--porcelain"]);
    run.mockImplementationOnce(async (request) => { expect(await write(request, "novo.ts", "criado\n")).toBeNull(); return answer(); })
      .mockImplementationOnce(async (request) => {
        expect(await readFile(join(request.cwd, "novo.ts"), "utf8")).toBe("criado\n");
        expect(await write(request, "novo.ts", "editado\n")).toBeNull();
        return answer();
      });
    const id = approved([step("a"), step("b", { dependsOn: ["a"] })]);
    await start(id);
    expect(goals.get(id).status).toBe("completed");
    expect(run).toHaveBeenCalledTimes(2);
    const [first, second] = run.mock.calls.map(([request]) => request);
    const worktree = worktreeOf(id);
    expect(worktree).toMatchObject({ branch: expect.stringMatching(/^eleazar\/meta-criar-modulo-/), sourceDirty: true });
    expect(first).toMatchObject({ cwd: join(worktree.path, "src"), editPolicy: "scope", managedWorktreeRoots: [worktree.path], autonomy: { rules: { read: "allow", create: "allow", edit: "allow" } } });
    expect(second!.cwd).toBe(first!.cwd);
    expect(first!.prompt).not.toContain("solto.ts");
    expect(await readFile(join(worktree.path, "src", "novo.ts"), "utf8")).toBe("editado\n");
    // The criterion was observed in the worktree: the original folder never had the file.
    expect(existsSync(join(repository, "src", "novo.ts"))).toBe(false);
    expect(await readFile(join(repository, "guia.md"), "utf8")).toBe("rascunho do operador\n");
    expect(await runGit(repository, ["status", "--porcelain"])).toBe(before);
    expect(execution.controls.view(id).worktrees).toMatchObject([{ branch: worktree.branch, issue: null }]);
    expect(audited.map(({ action, path, decision }) => [action, path, decision])).toEqual([
      ["create", "novo.ts", "authorized"], ["create", "src/novo.ts", "applied"], ["edit", "novo.ts", "authorized"], ["edit", "src/novo.ts", "applied"]]);
  });

  it("uma etapa de leitura do mesmo plano também usa a worktree, sem poder escrever", async () => {
    run.mockImplementationOnce(async (request) => { await write(request, "novo.ts", "x"); return answer(); })
      .mockImplementationOnce(async (request) => {
        expect(request.autonomy!.rules).toMatchObject({ create: "deny", edit: "deny" });
        expect(await write(request, "novo.ts", "y")).toContain("somente de leitura");
        return answer();
      });
    const id = approved([step("a"), step("b", { dependsOn: ["a"], permissions: { create: false, edit: false, targets: [] } })]);
    await start(id);
    expect(run.mock.calls[1]![0].cwd).toBe(run.mock.calls[0]![0].cwd);
    expect(run.mock.calls[1]![0].prompt).toContain("Feito");
    expect(goals.get(id).status).toBe("completed");
  });

  it("bloqueia quando o isolamento se perde, preserva o trabalho e não recria nada", async () => {
    run.mockImplementationOnce(async (request) => {
      await write(request, "novo.ts", "parcial");
      await rm(join(dirname(request.cwd), ".git"));
      expect(() => { request.assertAreaScope!(); }).toThrow("isolamento");
      return answer();
    });
    const id = approved([step("a")]);
    await start(id);
    expect(attempts(id)).toMatchObject([{ state: "failed", failure: expect.stringContaining("isolamento") }]);
    await start(id);
    expect(goals.get(id)).toMatchObject({ status: "paused", statusReason: expect.stringContaining("isolamento") });
    expect(run).toHaveBeenCalledOnce();
    expect(await readFile(join(worktreeOf(id).path, "src", "novo.ts"), "utf8")).toBe("parcial");
    expect(existsSync(join(repository, "src", "novo.ts"))).toBe(false);
    expect(execution.controls.view(id).worktrees[0]!.issue).toContain("isolamento");
  });

  it("uma troca de branch também bloqueia", async () => {
    run.mockResolvedValueOnce(answer({ status: "error", response: "" }));
    const id = approved([step("a")]);
    await start(id);
    await runGit(worktreeOf(id).path, ["switch", "--quiet", "-c", "outra"]);
    await start(id);
    expect(goals.get(id)).toMatchObject({ status: "paused", statusReason: expect.stringContaining("isolamento") });
    expect(run).toHaveBeenCalledOnce();
  });

  it("reprova uma mudança que não passou pela autorização e mantém os arquivos para a nova tentativa", async () => {
    run.mockImplementationOnce(async (request) => {
      await write(request, "novo.ts", "ok");
      await writeFile(join(request.cwd, "app.ts"), "por fora");
      return answer();
    }).mockImplementationOnce(async (request) => {
      expect(await readFile(join(request.cwd, "app.ts"), "utf8")).toBe("por fora");
      return answer();
    });
    const id = approved([step("a")]);
    await start(id);
    expect(attempts(id)).toMatchObject([{ state: "failed", failure: expect.stringContaining("sem autorização") }]);
    await start(id);
    expect(attempts(id)).toMatchObject([{ state: "failed" }, { state: "completed" }]);
    expect(store.goalWorktrees.listGoalWorktrees(id)).toHaveLength(1);
  });

  it("recusa uma pasta que não é a raiz de um repositório", async () => {
    await mkdir(join(home, "simples", "src"), { recursive: true });
    const plain = service.registerProject({ name: "Simples", path: join(home, "simples") });
    store.saveAutonomy(plain.id, { profile: "automatic", rules: {}, paths: [] });
    const permissions = { create: true, edit: false, targets: [{ areaId: null, directoryId: null, path: "src" }] };
    const id = approved([step("a", { projectId: plain.id, areaIds: [], permissions })], { projectId: plain.id, areaIds: [] });
    await start(id);
    expect(goals.get(id)).toMatchObject({ status: "paused", statusReason: expect.stringContaining("repositório Git") });
    expect(run).not.toHaveBeenCalled();
  });
});

describe("limites das ações", () => {
  it("recusa caminhos fora do plano, reservados, sensíveis ou com vínculos", async () => {
    let refused: Array<string | null> = [];
    run.mockImplementationOnce(async (request) => {
      await mkdir(join(request.cwd, "lib"));
      await writeFile(join(home, "fora.ts"), "fora");
      await link(join(home, "fora.ts"), join(request.cwd, "lib", "vinculo.ts"));
      for (const path of ["app.ts", "../guia.md", "lib/.env", "lib/../../.git", "lib/secrets.json", "lib/vinculo.ts", "library.ts"]) refused.push(await write(request, path, "x"));
      refused = [...refused, request.guardRead!(join(request.cwd, "lib", "secrets.json"))];
      return answer();
    });
    await start(approved([step("a", only("lib"))]));
    expect(refused).toHaveLength(8);
    expect(refused).not.toContain(null);
    expect(await readFile(join(home, "fora.ts"), "utf8")).toBe("fora");
    // The link was made by the test, and not through the host.
    expect(audited).toMatchObject([{ decision: "unexpected", path: "src/lib/vinculo.ts" }]);
  });

  it("nega o que pede aprovação e metas sem permissão, antes de criar a worktree", async () => {
    const asks = approved([step("a")], { permissions: { preset: "supervised" } });
    await start(asks);
    expect(goals.get(asks)).toMatchObject({ status: "paused", statusReason: expect.stringContaining("aprovação pontual") });
    expect(store.goalWorktrees.listGoalWorktrees(asks)).toEqual([]);
    const legacy = approved([step("a")], { permissions: undefined });
    await expect(start(legacy)).rejects.toThrow("só aceita etapas de leitura");
    expect(run).not.toHaveBeenCalled();
  });

  it("a porta de aprovações decide uma ação por vez", async () => {
    const decide = vi.fn<GoalActionApprovals["decide"]>(async ({ path }) => path === "novo.ts");
    execution = assemble({ decide });
    const chosen: Array<string | null | undefined> = [];
    run.mockImplementationOnce(async (request) => {
      expect(request.autonomy!.rules).toMatchObject({ create: "ask", edit: "ask" });
      const ask = async (path: string) => request.onWriteReview!({ sessionId: "s", toolCallId: path, title: "Criar arquivo", toolKind: "edit", locations: [join(request.cwd, path)],
        change: { digest: "d".repeat(64), before: null, after: "x", replaceAll: false }, options: [{ id: "once", name: "Permitir", kind: "allow_once" }, { id: "no", name: "Recusar", kind: "reject_once" }] });
      chosen.push(await ask("novo.ts"), await ask("outro.ts"), await ask("../guia.md"));
      await write(request, "novo.ts", "x");
      return answer();
    });
    const id = approved([step("a")], { permissions: { preset: "supervised" } });
    await start(id);
    expect(chosen).toEqual(["once", null, null]);
    expect(decide.mock.calls.map(([{ action, path, stepId }]) => [action, path, stepId])).toEqual([["create", "novo.ts", "a"], ["create", "outro.ts", "a"]]);
    expect(audited.map(({ decision }) => decision)).toEqual(["refused", "refused", "authorized", "applied"]);
  });
});

describe("compatibilidade", () => {
  it("só o Claude recebe etapas, e outro agente nunca entra no lugar", async () => {
    expect(ids.map((id) => goalCompatibility(descriptorOf(id))).map(({ provider, read, write: writes }) => [provider, read.eligible, writes.eligible]))
      .toEqual([["claude", true, true], ["codex", false, false], ["antigravity", false, false]]);
    const id = approved([step("a", { suggested: { provider: "codex", model: "small" } })]);
    await start(id);
    expect(goals.get(id)).toMatchObject({ status: "paused", statusReason: expect.stringContaining("não será trocado") });
    expect(run).not.toHaveBeenCalled();
    expect(store.goalWorktrees.listGoalWorktrees(id)).toEqual([]);
  });

  it("a API mostra o diagnóstico", async () => {
    const server = createControlRoomApi({ service, goals, goalPlans: plans, goalExecution: execution });
    servers.push(server);
    await new Promise<void>((resolve) => { server.listen(0, "127.0.0.1", resolve); });
    const response = await fetch(`http://127.0.0.1:${(server.address() as { port: number }).port}/api/control-room/goals/execution/compatibility`);
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject([{ provider: "claude", osSandbox: false }, { provider: "codex", checks: { perActionMediation: false } }, { provider: "antigravity" }]);
  });

  it("a sessão ACP consulta o host em cada leitura e escrita", async () => {
    const cwd = join(home, ".eleazar", "goal-worktrees", "m", "0-repo");
    await mkdir(cwd, { recursive: true });
    for (const name of ["sim.txt", "nao.txt"]) await writeFile(join(cwd, name), "x");
    const read = (name: string) => { const path = join(cwd, name); return { tool: { name: "Read", kind: "read", rawInput: { file_path: path }, locations: [{ path }] } }; };
    const created = join(cwd, "novo.txt");
    const client = new ClaudeAcpClient({ entryPath: fileURLToPath(new URL("./fixtures/fake-claude-acp-agent.mjs", import.meta.url)),
      resolveRuntime: async () => ({ path: process.execPath, version: "test", source: "user" }) });
    const guardWrite = vi.fn(() => null);
    const result = await client.run({ cwd, editPolicy: "scope", autonomy: { profile: "automatic", rules: { read: "allow", create: "allow", edit: "allow" }, paths: [] },
      managedWorktreeRoots: [cwd], assertAreaScope() {}, guardWrite, guardRead: (path) => path.endsWith("nao.txt") ? "recusado" : null,
      prompt: "POLICY_REQUESTS\n" + JSON.stringify({ requests: [read("sim.txt"), read("nao.txt"),
        { tool: { name: "Write", kind: "edit", rawInput: { file_path: created, content: "x" }, locations: [{ path: created }] } }] }) });
    expect(result.status, result.error).toBe("success");
    expect(JSON.parse(result.response)).toEqual([{ outcome: "selected", optionId: "once" }, { outcome: "cancelled" }, { outcome: "selected", optionId: "once" }]);
    expect(guardWrite).toHaveBeenCalledTimes(2);
  }, 15_000);
});
