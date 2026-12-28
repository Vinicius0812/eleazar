import { existsSync, writeFileSync } from "node:fs";
import { mkdir, mkdtemp, readdir, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import Database from "better-sqlite3";
import { afterEach, describe, expect, it, onTestFailed, vi } from "vitest";

import { GitRepositoryPublisher, withoutCredentials } from "../src/adapters/git-publisher.js";
import { addWorktree, runGit, runGitStep, type GitStep } from "../src/adapters/git-runner.js";
import { runProcess } from "../src/adapters/process-runner.js";
import type { AgentRunRequest, AgentRunResult, ProviderName, RouteDecision } from "../src/core/contracts.js";
import type { TaskWorktree } from "../src/core/control-room.js";
import type { ControlRoomService } from "../src/core/control-room-service.js";
import { GitWorktreeProvisioner } from "../src/core/git-worktree-provisioner.js";
import { OutboundActionService } from "../src/core/outbound-actions.js";
import { createControlRoomServer } from "../src/control-room/local-api.js";
import { createLocalControlRoomService } from "../src/control-room/local-service.js";
import { ControlRoomTaskExecutor, type ControlRoomTaskRunner } from "../src/control-room/task-executor.js";
import { SqliteControlRoomStore } from "../src/persistence/sqlite-control-room-store.js";
import { acpRegistry, downgradeToUnversioned } from "./helpers.js";
import { formatCommitMessage } from "../src/core/commit-message.js";

const temporaryDirectories: string[] = [];
const stores: SqliteControlRoomStore[] = [];
const executors: Array<{ service: ControlRoomService; executor: ControlRoomTaskExecutor }> = [];
const releaseRunners: Array<() => void> = [];
const gitCompletionWait = { timeout: 5_000 };
afterEach(async () => {
  for (const release of releaseRunners.splice(0)) release();
  try {
    for (const { service, executor } of executors.splice(0)) {
      const executions = service.store.listTasks().flatMap((task) => service.store.listExecutions(task.id));
      await vi.waitFor(() => expect(executions.filter(({ id }) => executor.isActive(id))).toEqual([]), { timeout: 5_000 });
    }
  } finally {
    for (const store of stores.splice(0)) store.close();
    await Promise.all(temporaryDirectories.splice(0).map((path) => rm(path, { recursive: true, force: true, maxRetries: 3 })));
  }
});

function createExecutor(service: ControlRoomService, runner: ControlRoomTaskRunner) {
  const executor = new ControlRoomTaskExecutor(service, runner, acpRegistry());
  executors.push({ service, executor });
  return executor;
}

describe("tarefa isolada em worktree", () => {
  it("roda em branch propria, continua na mesma worktree e nao toca o checkout do usuario", async () => {
    const { service, store, repository } = await fixture();
    const project = service.registerProject({ name: "Repo", path: repository });
    const task = service.createTask({ projectId: project.id, title: "Criar nota", prompt: "Crie nota.txt" });
    const runner = writingRunner("nota.txt");
    const executor = createExecutor(service, runner);

    await executor.start(task.id, "codex");
    await vi.waitFor(() => expect(store.getTask(task.id)?.status).toBe("completed"), gitCompletionWait);
    const [worktree] = store.listTaskWorktrees(task.id);
    expect(worktree).toMatchObject({ branch: expect.stringMatching(/^eleazar\/criar-nota-/), directoryId: project.directories[0]!.id });
    expect(runner.requests[0]).toMatchObject({ cwd: worktree!.path, prompt: expect.stringContaining(`Branch da tarefa: ${worktree!.branch}`) });
    expect(existsSync(join(worktree!.path, "nota.txt"))).toBe(true);
    expect(existsSync(join(repository, "nota.txt"))).toBe(false);
    expect(store.getTask(task.id)).toMatchObject({ branch: worktree!.branch, worktreePath: worktree!.path, usesWorktree: true });
    expect(store.listExecutionFiles(store.listExecutions(task.id)[0]!.id)).toMatchObject([{ path: "nota.txt", kind: "untracked" }]);

    await executor.continueTask(task.id, "Agora acrescente uma linha");
    await vi.waitFor(() => expect(store.getTask(task.id)?.status).toBe("completed"), gitCompletionWait);
    expect(runner.requests[1]).toMatchObject({ cwd: worktree!.path });
    expect(runner.requests[1]!.prompt).toContain("Agora acrescente uma linha");
    expect(runner.requests[1]!.prompt).toContain("Crie nota.txt");
    expect(store.listExecutions(task.id)).toMatchObject([{ prompt: "Agora acrescente uma linha", status: "completed" }, { prompt: null, status: "completed" }]);
    expect(store.listTaskWorktrees(task.id)).toHaveLength(1);
  });

  it("permite duas tarefas simultaneas no mesmo repositorio", async () => {
    const { service, store, repository } = await fixture();
    const project = service.registerProject({ name: "Repo", path: repository });
    const first = service.createTask({ projectId: project.id, title: "A", prompt: "Planeje A" });
    const second = service.createTask({ projectId: project.id, title: "B", prompt: "Planeje B" });
    const runner = writingRunner("a.txt", true);
    const executor = createExecutor(service, runner);
    await executor.start(first.id, "codex");
    await expect(executor.start(second.id, "codex")).resolves.toMatchObject({ status: "running", usesWorktree: true });
    expect(store.listTaskWorktrees(first.id)[0]!.path).not.toBe(store.listTaskWorktrees(second.id)[0]!.path);
    runner.release();
    await vi.waitFor(() => expect([first.id, second.id].map((id) => store.getTask(id)?.status)).toEqual(["completed", "completed"]), gitCompletionWait);
  });

  it("um projeto em modo direto roda na propria pasta, mesmo sendo Git", async () => {
    const { service, store, repository } = await fixture();
    const project = service.registerProject({ name: "Repo", path: repository });
    expect(project.isolation).toBe("worktree");
    const isolatedTask = service.createTask({ projectId: project.id, title: "Isolada", prompt: "Crie nota.txt" });
    const runner = writingRunner("nota.txt");
    const executor = createExecutor(service, runner);
    await executor.start(isolatedTask.id, "codex");
    await vi.waitFor(() => expect(store.getTask(isolatedTask.id)?.status).toBe("completed"), gitCompletionWait);

    const server = createControlRoomServer(service, executor);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    try {
      const address = server.address(); if (!address || typeof address === "string") throw new Error("Endereco ausente");
      const send = (id: string, isolation: string) => fetch(`http://127.0.0.1:${address.port}/api/control-room/projects/${id}/settings`, {
        method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ isolation }) });
      expect(await (await send(project.id, "direct")).json()).toMatchObject({ isolation: "direct" });
      expect((await send(project.id, "qualquer")).status).toBe(400);
      expect((await send("ausente", "direct")).status).toBe(404);
    } finally { await new Promise<void>((resolve) => server.close(() => resolve())); }

    const task = service.createTask({ projectId: project.id, title: "Direta", prompt: "Crie nota.txt" });
    await executor.start(task.id, "codex");
    await vi.waitFor(() => expect(store.getTask(task.id)?.status).toBe("completed"), gitCompletionWait);
    expect(runner.requests.at(-1)!.cwd).toBe(repository);
    expect(existsSync(join(repository, "nota.txt"))).toBe(true);
    expect(store.getTask(task.id)).toMatchObject({ usesWorktree: false, branch: null });
    // A task that already owns a worktree keeps its unfinished work there.
    expect(service.isolatesTask(isolatedTask.id)).toBe(true);
    const direct = service.registerProject({ name: "Direto", path: await temporary("eleazar-direct-"), isolation: "direct" });
    expect(store.getProject(direct.id)?.isolation).toBe("direct");
  });

  it("anuncia a falha de preparo com o motivo do Git e nao deixa restos no repositorio", async () => {
    const { service, store, repository } = await fixture();
    await writeFile(join(repository, ".gitattributes"), "*.txt filter=quebrado\n");
    await writeFile(join(repository, "dados.txt"), "x\n");
    await git(repository, ["add", "."]);
    await git(repository, ["commit", "-m", "dados"]);
    await git(repository, ["config", "filter.quebrado.smudge", "comando-que-nao-existe-eleazar"]);
    await git(repository, ["config", "filter.quebrado.required", "true"]);
    const project = service.registerProject({ name: "Repo", path: repository });
    const task = service.createTask({ projectId: project.id, title: "Falhar", prompt: "Leia" });
    const executor = createExecutor(service, writingRunner("nota.txt"));
    const published: string[] = [];
    const started = executor.start(task.id, "codex");
    started.catch(() => undefined);
    await vi.waitFor(() => expect(store.listExecutions(task.id)).toHaveLength(1));
    const execution = store.listExecutions(task.id)[0]!;
    service.onExecutionEvent(execution.id, (event) => published.push(event.kind));

    await expect(started).rejects.toThrow(/A execucao nao foi preparada: git worktree falhou \(codigo 128\): .+/);
    expect(published).toEqual(["failed"]);
    expect(store.getExecution(execution.id)).toMatchObject({ status: "failed", summary: expect.stringMatching(/dados\.txt|quebrado|comando-que/) });
    expect((await git(repository, ["worktree", "list", "--porcelain"])).match(/^worktree /gm)).toHaveLength(1);
    expect(await git(repository, ["branch", "--list", "eleazar/*"])).toBe("");
  });

  it("cancelar durante o preparo interrompe o Git e limpa a worktree parcial", async () => {
    const { service, store, repository } = await fixture();
    await writeFile(join(repository, ".gitattributes"), "*.txt filter=lento\n");
    await writeFile(join(repository, "dados.txt"), "x\n");
    await git(repository, ["add", "."]);
    await git(repository, ["commit", "-m", "dados"]);
    // The marker stays outside the worktree; `exec` keeps the same process tree as a plain `sleep 30`.
    const filterStarted = join(await temporary("eleazar-smudge-"), "iniciado");
    await git(repository, ["config", "filter.lento.smudge", `echo pronto > '${filterStarted.replaceAll("\\", "/")}' && exec sleep 30`]);
    const project = service.registerProject({ name: "Repo", path: repository });
    const task = service.createTask({ projectId: project.id, title: "Cancelar", prompt: "Leia" });
    const executor = createExecutor(service, writingRunner("nota.txt"));
    const started = executor.start(task.id, "codex");
    started.catch(() => undefined);
    await vi.waitFor(async () => expect((await git(repository, ["worktree", "list", "--porcelain"])).match(/^worktree /gm)).toHaveLength(2), { timeout: 10_000 });
    // Git registers the worktree before writing its files. Only when the filter of the last file runs are the others
    // complete; a file cut in half is rightly kept for manual recovery, which is not what this test covers.
    await vi.waitFor(() => expect(existsSync(filterStarted)).toBe(true), { timeout: 10_000 });
    const executionId = store.listExecutions(task.id)[0]!.id;
    const before = Date.now();
    executor.cancel(executionId);
    await started.catch(() => undefined);
    // Why a folder was kept, if it was: the assertions below only show how many are left.
    const reasons = store.listLogs(executionId).map(({ message }) => message);
    onTestFailed(() => { if (reasons.length) console.error("Limpeza da worktree cancelada:", reasons.join("\n")); });
    await expect(started).rejects.toThrow("cancelada durante a preparacao");
    expect(Date.now() - before).toBeLessThan(15_000);
    expect(store.getTask(task.id)).toMatchObject({ status: "cancelled", dispatchLease: null });
    expect((await git(repository, ["worktree", "list", "--porcelain"])).match(/^worktree /gm)).toHaveLength(1);
    expect(await git(repository, ["branch", "--list", "eleazar/*"])).toBe("");
  }, 60_000);

  it.runIf(process.platform === "win32")("cria e le arquivos cujo caminho passa do limite do Windows", async () => {
    const { service, store, repository } = await fixture();
    const name = `${"pasta-".repeat(12)}/${"longa-".repeat(12)}/${"arquivo-".repeat(8)}.md`;
    const hash = (await git(repository, ["rev-parse", "HEAD:README.md"])).trim();
    // Straight into the index, because the test's own checkout would also exceed the limit.
    await git(repository, ["update-index", "--add", "--cacheinfo", `100644,${hash},${name}`]);
    await git(repository, ["commit", "-m", "caminho longo"]);
    const project = service.registerProject({ name: "Repo", path: repository });
    const task = service.createTask({ projectId: project.id, title: "Longa", prompt: "Crie nota.txt" });
    const executor = createExecutor(service, writingRunner("nota.txt"));
    await executor.start(task.id, "codex");
    await vi.waitFor(() => expect(store.getTask(task.id)?.status).toBe("completed"), gitCompletionWait);
    const [worktree] = store.listTaskWorktrees(task.id);
    expect(join(worktree!.path, name).length).toBeGreaterThan(260);
    // Without the setting Git would list the long file as deleted.
    expect(store.listExecutionFiles(store.listExecutions(task.id)[0]!.id)).toMatchObject([{ path: "nota.txt" }]);
    const state = await new GitRepositoryPublisher().inspect(worktree!);
    expect(state.files).toEqual(["nota.txt"]);
  }, 20_000);

  it("uma pasta comum, sem Git, roda direto no lugar e aceita continuacao", async () => {
    const { service, store } = await fixture();
    const folder = await temporary("eleazar-plain-folder-");
    const project = service.registerProject({ name: "Pasta", path: folder });
    const task = service.createTask({ projectId: project.id, title: "Anotar", prompt: "Crie nota.txt" });
    const runner = writingRunner("nota.txt");
    const executor = createExecutor(service, runner);

    await executor.start(task.id, "codex");
    await vi.waitFor(() => expect(store.getTask(task.id)?.status).toBe("completed"), gitCompletionWait);
    expect(runner.requests[0]!.cwd).toBe(folder);
    expect(existsSync(join(folder, "nota.txt"))).toBe(true);
    expect(store.getTask(task.id)).toMatchObject({ usesWorktree: false, branch: null, worktreePath: null });
    expect(store.listTaskWorktrees(task.id)).toEqual([]);

    await executor.continueTask(task.id, "Continue");
    await vi.waitFor(() => expect(store.listExecutions(task.id)).toMatchObject([{ status: "completed" }, { status: "completed" }]), { timeout: 5_000 });
    expect(runner.requests[1]!.cwd).toBe(folder);

    const actions = new OutboundActionService(store, new GitRepositoryPublisher());
    await expect(actions.request(task.id, { kind: "commit", title: "x" })).rejects.toThrow();
  });

  it("recusa nova mensagem enquanto o turno nao terminou e expoe a rota HTTP", async () => {
    const { service, store, repository } = await fixture();
    const project = service.registerProject({ name: "Repo", path: repository });
    const task = service.createTask({ projectId: project.id, title: "A", prompt: "Planeje A" });
    const runner = writingRunner("a.txt");
    const executor = createExecutor(service, runner);
    await expect(executor.continueTask(task.id, "cedo demais")).rejects.toThrow("depois que o turno anterior terminar");
    await executor.start(task.id, "codex");
    await vi.waitFor(() => expect(store.getTask(task.id)?.status).toBe("completed"), gitCompletionWait);

    const server = createControlRoomServer(service, executor);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    try {
      const address = server.address(); if (!address || typeof address === "string") throw new Error("Endereco ausente");
      const response = await fetch(`http://127.0.0.1:${address.port}/api/control-room/tasks/${task.id}/messages`, {
        method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ prompt: "Mais um passo" }) });
      expect(response.status).toBe(202);
      await vi.waitFor(() => expect(store.listExecutions(task.id)).toMatchObject([{ prompt: "Mais um passo", status: "completed" }, { status: "completed" }]), gitCompletionWait);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  }, 30_000);

  it("remove a worktree limpa, mantem a branch e recusa quando ha trabalho sem commit", async () => {
    const { service, store, repository } = await fixture();
    const project = service.registerProject({ name: "Repo", path: repository });
    const task = service.createTask({ projectId: project.id, title: "Limpar", prompt: "Crie nota.txt" });
    const executor = createExecutor(service, writingRunner("nota.txt"));
    await executor.start(task.id, "codex");
    await vi.waitFor(() => expect(store.getTask(task.id)?.status).toBe("completed"), gitCompletionWait);
    const [worktree] = store.listTaskWorktrees(task.id);

    await expect(service.removeTaskWorktrees(task.id)).rejects.toThrow("alteracoes sem commit");
    expect(existsSync(worktree!.path)).toBe(true);
    await rm(join(worktree!.path, "nota.txt"));
    await expect(service.removeTaskWorktrees(task.id)).resolves.toMatchObject({ worktreePath: null, branch: null });
    expect(existsSync(worktree!.path)).toBe(false);
    expect((await git(repository, ["branch", "--list", worktree!.branch])).trim()).toContain(worktree!.branch);
  });

  /** A finished isolated task whose work is committed on its branch and whose worktree was removed. */
  async function removedWorktree() {
    const context = await fixture();
    const project = context.service.registerProject({ name: "Repo", path: context.repository });
    const task = context.service.createTask({ projectId: project.id, title: "Continuar", prompt: "Crie nota.txt" });
    const runner = writingRunner("nota.txt");
    const executor = createExecutor(context.service, runner);
    await executor.start(task.id, "codex");
    await vi.waitFor(() => expect(context.store.getTask(task.id)?.status).toBe("completed"), gitCompletionWait);
    const worktree = context.store.listTaskWorktrees(task.id)[0]!;
    await git(worktree.path, ["add", "nota.txt"]);
    await git(worktree.path, ["commit", "-m", "nota"]);
    await context.service.removeTaskWorktrees(task.id);
    expect(existsSync(worktree.path)).toBe(false);
    const untouched = async () => {
      expect(existsSync(join(context.repository, "nota.txt"))).toBe(false);
      expect(await git(context.repository, ["status", "--porcelain"])).toBe("");
      expect(runner.requests.every((request) => request.cwd !== context.repository)).toBe(true);
    };
    return { ...context, project, task, runner, executor, worktree, untouched };
  }

  it("depois da remocao, o novo turno recria a worktree na mesma branch e preserva o commit base", async () => {
    const { service, store, repository, project, task, runner, executor, worktree, untouched } = await removedWorktree();
    // Neither a newer HEAD nor the direct mode may change where the task continues.
    await git(repository, ["commit", "--allow-empty", "-m", "outro trabalho"]);
    service.setProjectIsolation(project.id, "direct");
    await executor.continueTask(task.id, "Acrescente uma linha");
    await vi.waitFor(() => expect(store.getTask(task.id)?.status).toBe("completed"), gitCompletionWait);
    expect(store.listTaskWorktrees(task.id)).toMatchObject([{ path: worktree.path, branch: worktree.branch, baseCommit: worktree.baseCommit }]);
    expect(runner.requests[1]!.cwd).toBe(worktree.path);
    expect((await readFile(join(worktree.path, "nota.txt"), "utf8")).match(/linha/g)).toHaveLength(2);
    expect((await git(worktree.path, ["branch", "--show-current"])).trim()).toBe(worktree.branch);
    await untouched();

    await git(worktree.path, ["commit", "-am", "segunda"]);
    await service.removeTaskWorktrees(task.id);
    await executor.continueTask(task.id, "Mais uma");
    await vi.waitFor(() => expect(store.getTask(task.id)?.status).toBe("completed"), gitCompletionWait);
    expect(store.listTaskWorktrees(task.id)[0]!.baseCommit).toBe(worktree.baseCommit);
    await untouched();
  }, 30_000);

  it.each([
    ["a branch foi apagada", "nao existe mais", async (repository: string, worktree: TaskWorktree) => { await git(repository, ["branch", "-D", worktree.branch]); }],
    ["a branch foi reescrita", "foi reescrita", async (repository: string, worktree: TaskWorktree) => {
      const orphan = (await git(repository, ["commit-tree", "HEAD^{tree}", "-m", "sem historico"])).trim();
      await git(repository, ["branch", "-f", worktree.branch, orphan]);
    }],
    ["a branch esta em outra worktree", "git worktree falhou", async (repository: string, worktree: TaskWorktree) => {
      await git(repository, ["worktree", "add", join(await temporary("eleazar-other-worktree-"), "outra"), worktree.branch]);
    }],
    ["o destino tem outro conteudo", "ja tem outro conteudo", async (_repository: string, worktree: TaskWorktree) => {
      await mkdir(worktree.path, { recursive: true });
      await writeFile(join(worktree.path, "do-usuario.txt"), "manter\n");
    }]
  ])("bloqueia o novo turno quando %s, sem usar a pasta original", async (_name, reason, prepare) => {
    const { store, repository, task, runner, executor, worktree, untouched } = await removedWorktree();
    await prepare(repository, worktree);
    await expect(executor.continueTask(task.id, "Continue")).rejects.toThrow(reason);
    expect(store.getTask(task.id)).toMatchObject({ status: "failed", dispatchLease: null });
    expect(store.listTaskWorktrees(task.id)).toEqual([]);
    expect(runner.requests).toHaveLength(1);
    if (reason.includes("conteudo")) expect(await readFile(join(worktree.path, "do-usuario.txt"), "utf8")).toBe("manter\n");
    await untouched();
  }, 30_000);

  /** A task over two repositories, API and Web, already approved. */
  async function twoRepositories() {
    const context = await fixture();
    const second = (await fixture()).repository;
    const project = context.service.registerProject({ name: "Composto", directories: [{ name: "API", path: context.repository }, { name: "Web", path: second }] });
    const task = context.service.createTask({ projectId: project.id, title: "Duas pastas", prompt: "Crie nota.txt",
      directoryIds: project.directories.map((item) => item.id), scopeConfirmed: true });
    const dispatch = (fromStatus: "queued" | "failed" | "completed" = "queued") => context.service.dispatch(task.id,
      { selectedProvider: "codex", reason: "teste", candidates: [], requestedActions: ["create_worktree"], fromStatus });
    const finish = (lease: string) => context.service.finishProviderRun(task.id, lease, { provider: "codex", status: "success", response: "feito", durationMs: 1 });
    const checkouts = async (repository: string) => (await git(repository, ["worktree", "list", "--porcelain"])).match(/^worktree /gm)!.length - 1;
    const branches = async (repository: string) => (await git(repository, ["branch", "--list", "eleazar/*"])).trim();
    return { ...context, second, project, task, dispatch, finish, checkouts, branches };
  }

  it("uma falha na segunda pasta desfaz a primeira, e a nova tentativa parte do HEAD atual", async () => {
    const { store, repository, second, task, dispatch, checkouts, branches } = await twoRepositories();
    await writeFile(join(second, ".gitattributes"), "*.txt filter=quebrado\n");
    await writeFile(join(second, "dados.txt"), "x\n");
    await git(second, ["add", "."]);
    await git(second, ["commit", "-m", "dados"]);
    await git(second, ["config", "filter.quebrado.smudge", "comando-que-nao-existe-eleazar"]);
    await git(second, ["config", "filter.quebrado.required", "true"]);
    await expect(dispatch()).resolves.toMatchObject({ status: "failed", dispatchLease: null });
    expect(store.listTaskWorktrees(task.id)).toEqual([]);
    for (const path of [repository, second]) {
      expect(await checkouts(path)).toBe(0);
      expect(await branches(path)).toBe("");
    }

    await git(second, ["config", "filter.quebrado.required", "false"]);
    await git(second, ["config", "--unset", "filter.quebrado.smudge"]);
    await git(repository, ["commit", "--allow-empty", "-m", "outro trabalho"]);
    await expect(dispatch("failed")).resolves.toMatchObject({ status: "running" });
    const heads = await Promise.all([repository, second].map(async (path) => (await git(path, ["rev-parse", "HEAD"])).trim()));
    expect(store.listTaskWorktrees(task.id).map((item) => item.baseCommit)).toEqual(heads);
  }, 30_000);

  it("se o banco recusa o preparo, as pastas criadas são desfeitas", async () => {
    const { store, repository, second, task, dispatch, checkouts, branches } = await twoRepositories();
    vi.spyOn(store, "completeDispatchPreparation").mockImplementationOnce(() => { throw new Error("disco cheio"); });
    await expect(dispatch()).resolves.toMatchObject({ status: "failed" });
    expect(store.listExecutions(task.id)[0]?.summary).toBe("disco cheio");
    for (const path of [repository, second]) {
      expect(await checkouts(path)).toBe(0);
      expect(await branches(path)).toBe("");
    }
  }, 30_000);

  it("se outro programa escreveu na pasta antes da recusa do banco, ela é mantida e a execução avisa", async () => {
    const { service, store, repository, second, task, dispatch, checkouts } = await twoRepositories();
    let concurrent = "";
    const writeThen = (finish: () => null) => vi.spyOn(store, "completeDispatchPreparation").mockImplementationOnce((_taskId, _leaseId, worktrees) => {
      concurrent = join(worktrees![0]!.path, "do-usuario.txt");
      writeFileSync(concurrent, "manter\n");
      return finish();
    });
    writeThen(() => { throw new Error("disco cheio"); });
    await expect(dispatch()).resolves.toMatchObject({ status: "failed" });
    expect(store.listExecutions(task.id)[0]?.summary).toMatch(/^disco cheio .*recuperacao manual/);
    expect(await readFile(concurrent, "utf8")).toBe("manter\n");
    expect([await checkouts(repository), await checkouts(second)]).toEqual([1, 0]);

    // A cancelled attempt cannot fail any more, so the warning goes to its log.
    const other = service.createTask({ projectId: task.projectId, title: "Outra", prompt: "Crie nota.txt" });
    writeThen(() => { service.transitionTask(other.id, "cancelled"); return null; });
    await expect(service.dispatch(other.id, { selectedProvider: "codex", reason: "teste", candidates: [], requestedActions: ["create_worktree"] }))
      .resolves.toMatchObject({ status: "cancelled" });
    expect(await readFile(concurrent, "utf8")).toBe("manter\n");
    expect(store.listLogs(store.listExecutions(other.id)[0]!.id)).toMatchObject([{ level: "error", message: expect.stringContaining("recuperacao manual") }]);
  }, 30_000);

  /**
   * The provisioner over real Git, with a hook around `git worktree add` to simulate failures and other programs.
   * `step` replaces the Git processes inside that command, to stop it between two stages.
   */
  async function provisionerFixture(add: (run: () => Promise<string>, target: string, repository: string) => Promise<string> = (run) => run(),
    step: GitStep = runGitStep) {
    const { service, repository } = await fixture();
    await writeFile(join(repository, ".gitignore"), "*.local\n");
    await mkdir(join(repository, "src"));
    await writeFile(join(repository, "src", "codigo.txt"), "codigo\n");
    await git(repository, ["add", "."]);
    await git(repository, ["commit", "-m", "conteudo"]);
    const project = service.registerProject({ name: "Repo", path: repository });
    const task = service.createTask({ projectId: project.id, title: "Desfazer", prompt: "Crie nota.txt" });
    const root = join(await temporary("eleazar-provisioner-"), "worktrees");
    const target = join(root, task.id, `0-${project.directories[0]!.name.toLowerCase().replace(/[^a-z0-9]+/g, "-").slice(0, 24).replace(/^-+|-+$/g, "")}`);
    const provisioner = new GitWorktreeProvisioner(root, (cwd, args, signal) =>
      args.includes("add") ? add(() => addWorktree(step, cwd, args, signal)!, target, repository) : runGit(cwd, args, signal));
    const prepare = (signal?: AbortSignal) => provisioner.prepare(project, task, project.directories, signal);
    const registered = async () => (await git(repository, ["worktree", "list", "--porcelain"])).match(/^worktree /gm)!.length - 1;
    const branches = async () => (await git(repository, ["branch", "--list", "eleazar/*"])).trim();
    return { provisioner, prepare, target, registered, branches };
  }

  it("desfaz um checkout intacto sem deixar pasta, registro ou branch", async () => {
    const { provisioner, prepare, target, registered, branches } = await provisionerFixture();
    const made = await prepare();
    expect(made[0]!.path).toBe(target);
    expect(existsSync(join(target, "src", "codigo.txt"))).toBe(true);
    await provisioner.release(made);
    expect(existsSync(target)).toBe(false);
    expect(await registered()).toBe(0);
    expect(await branches()).toBe("");
  }, 30_000);

  it.each([
    ["um arquivo novo", async (target: string) => { await writeFile(join(target, "novo.txt"), "manter\n"); }],
    ["um arquivo ignorado", async (target: string) => { await writeFile(join(target, "src", "segredo.local"), "manter\n"); }],
    ["um arquivo alterado", async (target: string) => { await writeFile(join(target, "README.md"), "manter\n"); }],
    ["uma pasta vazia", async (target: string) => { await mkdir(join(target, "vazia")); }],
    ["um commit novo", async (target: string) => { await git(target, ["commit", "--allow-empty", "-m", "manter"]); }],
    ["outra branch", async (target: string) => { await git(target, ["checkout", "-b", "do-usuario"]); }],
    ["um bloqueio", async (target: string) => { await git(target, ["worktree", "lock", target]); }]
  ])("não desfaz a worktree que recebeu %s", async (_name, change) => {
    const { provisioner, prepare, target, registered, branches } = await provisionerFixture();
    const made = await prepare();
    await change(target);
    const before = await readdir(target, { recursive: true });
    await expect(provisioner.release(made)).rejects.toThrow("recuperacao manual");
    expect(await readdir(target, { recursive: true })).toEqual(before);
    expect(await registered()).toBe(1);
    expect(await branches()).not.toBe("");
  }, 30_000);

  it("mantém os arquivos que outro programa criou no destino depois da verificação", async () => {
    const { prepare, target } = await provisionerFixture(async (run, folder) => {
      await mkdir(folder, { recursive: true });
      await writeFile(join(folder, "do-usuario.txt"), "manter\n");
      return run();
    });
    await expect(prepare()).rejects.toThrow(/git worktree falhou.*recuperacao manual/);
    expect(await readFile(join(target, "do-usuario.txt"), "utf8")).toBe("manter\n");
  }, 30_000);

  /** What a killed `git worktree add` leaves: the lock and some files, but no index. */
  const interruptedAdd = (change: (target: string) => Promise<void>) => async (run: () => Promise<string>, target: string): Promise<string> => {
    await run();
    const gitDirectory = (await git(target, ["rev-parse", "--absolute-git-dir"])).trim();
    await writeFile(join(gitDirectory, "locked"), "initializing");
    await rm(join(gitDirectory, "index"));
    await rm(join(target, "README.md"));
    await change(target);
    throw new Error("Git interrompido");
  };

  it("limpa um checkout interrompido quando só há arquivos do commit", async () => {
    const { prepare, target, registered, branches } = await provisionerFixture(interruptedAdd(async () => undefined));
    await expect(prepare()).rejects.toThrow(/^Git interrompido$/);
    expect(existsSync(target)).toBe(false);
    expect(await registered()).toBe(0);
    expect(await branches()).toBe("");
  }, 30_000);

  it.each([
    ["ignorado", "dados.local"],
    ["do commit, mas alterado", "src/codigo.txt"]
  ])("mantém um checkout interrompido com arquivo %s e não o reaproveita", async (_name, file) => {
    const { prepare, target, registered } = await provisionerFixture(interruptedAdd((folder) => writeFile(join(folder, file), "manter\n")));
    await expect(prepare()).rejects.toThrow(/^Git interrompido .*recuperacao manual/);
    expect(await readFile(join(target, file), "utf8")).toBe("manter\n");
    expect(existsSync(join(target, ".gitignore"))).toBe(true);
    expect(await registered()).toBe(1);
    await expect(prepare()).rejects.toThrow("bloqueada ou incompleta");
    expect(await readFile(join(target, file), "utf8")).toBe("manter\n");
  }, 30_000);

  it("mantém a pasta e a branch quando o Git interrompido já apagou o registro da worktree", async () => {
    // A plain `git worktree add` whose checkout child dies first starts its own cleanup: the record goes before the
    // folder. `runGit` avoids that, but a folder without its record must still never be deleted.
    const { prepare, target, registered, branches } = await provisionerFixture(async (run, folder, repository) => {
      await run();
      // Git computed the folder to delete, so it must be a direct child of this temporary repository's records.
      const records = await realpath(join(repository, ".git", "worktrees"));
      const record = await realpath((await git(folder, ["rev-parse", "--absolute-git-dir"])).trim());
      if (!temporaryDirectories.includes(repository) || dirname(record) !== records) throw new Error(`Registro fora do repositorio temporario: ${record}`);
      await rm(record, { recursive: true });
      throw new Error("Git interrompido");
    });
    await expect(prepare()).rejects.toThrow(/^Git interrompido .*recuperacao manual: ela nao e uma worktree criada por esta tentativa/);
    expect(await readFile(join(target, "src", "codigo.txt"), "utf8")).toMatch(/^codigo\r?\n$/);
    expect(await registered()).toBe(0);
    expect(await branches()).toMatch(/^eleazar\/desfazer-/);
  }, 30_000);

  it("cancelar durante o registro espera o Git terminar, não grava arquivos e desfaz tudo", async () => {
    const controller = new AbortController();
    const steps: Array<{ args: readonly string[]; signal: AbortSignal | undefined }> = [];
    const { prepare, target, registered, branches } = await provisionerFixture(undefined, (cwd, args, signal, label) => {
      steps.push({ args, signal });
      controller.abort();
      return runGitStep(cwd, args, signal, label);
    });
    await expect(prepare(controller.signal)).rejects.toThrow(/^Preparacao cancelada\.$/);
    expect(steps).toHaveLength(1);
    expect(steps[0]!.args).toContain("--no-checkout");
    expect(steps[0]!.signal).toBeUndefined();
    expect(existsSync(target)).toBe(false);
    expect(await registered()).toBe(0);
    expect(await branches()).toBe("");
  }, 30_000);

  /** Stops the stage that writes the files after `change`, leaving the record and the lock exactly as Git made them. */
  const interruptedFiles = (change: (target: string) => Promise<void>): GitStep => async (cwd, args, signal, label) => {
    const output = await runGitStep(cwd, args, signal, label);
    if (!args.includes("checkout-index")) return output;
    const gitDirectory = (await git(cwd, ["rev-parse", "--absolute-git-dir"])).trim();
    if (!existsSync(join(gitDirectory, "locked"))) throw new Error("A worktree deveria estar travada");
    await change(cwd);
    throw new Error("Git interrompido");
  };

  it.each([
    ["no meio", async (target: string) => { await rm(join(target, "README.md")); }],
    ["logo depois do último arquivo", async () => undefined]
  ])("limpa a worktree quando a gravação dos arquivos é interrompida %s", async (_name, change) => {
    const { prepare, target, registered, branches } = await provisionerFixture(undefined, interruptedFiles(change));
    await expect(prepare()).rejects.toThrow(/^Git interrompido$/);
    expect(existsSync(target)).toBe(false);
    expect(await registered()).toBe(0);
    expect(await branches()).toBe("");
  }, 30_000);

  it("mantém o registro, a branch e o arquivo incerto quando a gravação é interrompida", async () => {
    const { prepare, target, registered, branches } = await provisionerFixture(undefined,
      interruptedFiles((folder) => writeFile(join(folder, "dados.local"), "manter\n")));
    await expect(prepare()).rejects.toThrow(/^Git interrompido .*recuperacao manual/);
    expect(await readFile(join(target, "dados.local"), "utf8")).toBe("manter\n");
    expect(await registered()).toBe(1);
    expect(await branches()).not.toBe("");
  }, 30_000);

  it("não sobrescreve o arquivo que outro programa criou entre o registro e a gravação", async () => {
    const commands: string[] = [];
    let folder = "";
    const { prepare, target, registered } = await provisionerFixture((run, path) => { folder = path; return run(); }, async (cwd, args, signal, label) => {
      commands.push(["read-tree", "checkout-index", "rev-parse"].find((name) => args.includes(name)) ?? "worktree");
      const output = await runGitStep(cwd, args, signal, label);
      await writeFile(join(folder, "README.md"), "manter\n");
      return output;
    });
    await expect(prepare()).rejects.toThrow(/Outro programa criou arquivos.*recuperacao manual/);
    expect(commands).toEqual(["worktree", "rev-parse"]);
    expect(await readFile(join(target, "README.md"), "utf8")).toBe("manter\n");
    expect(await registered()).toBe(1);
  }, 30_000);

  it.each([
    ["um arquivo do commit", "README.md"],
    ["uma pasta do commit", "src"]
  ])("não sobrescreve o que ocupou o lugar de %s depois da última verificação", async (_name, name) => {
    let collided = false;
    const { prepare, target, registered, branches } = await provisionerFixture(undefined, async (cwd, args, signal, label) => {
      // Every check has already passed here: only Git itself can still refuse the path.
      if (args.includes("checkout-index")) {
        await writeFile(join(cwd, name), "manter\n");
        collided = true;
      }
      return runGitStep(cwd, args, signal, label);
    });
    await expect(prepare()).rejects.toThrow(/git worktree falhou.*recuperacao manual/);
    expect(collided).toBe(true);
    expect(await readFile(join(target, name), "utf8")).toBe("manter\n");
    expect(await registered()).toBe(1);
    expect(await branches()).not.toBe("");
    await expect(prepare()).rejects.toThrow("bloqueada ou incompleta");
  }, 30_000);

  it.each([
    ["outro repositório", "add", false],
    ["outra worktree do mesmo repositório", "add", true],
    ["outro repositório, já com o índice pronto", "read-tree", false]
  ])("não grava arquivos quando o .git passa a apontar para %s", async (_name, after, sibling) => {
    const other = (await fixture()).repository;
    const commands: string[] = [];
    let folder = "";
    let source = "";
    let index = "";
    let before: Buffer | undefined;
    const { prepare, target } = await provisionerFixture((run, path, repository) => { folder = path; source = repository; return run(); }, async (cwd, args, signal, label) => {
      commands.push(["read-tree", "checkout-index", "rev-parse"].find((name) => args.includes(name)) ?? "worktree");
      const output = await runGitStep(cwd, args, signal, label);
      if (args.includes(after)) {
        let gitDirectory = join(other, ".git");
        if (sibling) {
          const path = join(await temporary("eleazar-sibling-"), "irma");
          await git(source, ["worktree", "add", "--detach", path]);
          gitDirectory = (await git(path, ["rev-parse", "--absolute-git-dir"])).trim();
        }
        index = join(gitDirectory, "index");
        before = await readFile(index);
        // Removed first because Windows refuses to rewrite a hidden file.
        await rm(join(folder, ".git"));
        await writeFile(join(folder, ".git"), `gitdir: ${gitDirectory}\n`);
      }
      return output;
    });
    await expect(prepare()).rejects.toThrow(/nao corresponde ao registro.*recuperacao manual/);
    expect(commands).toEqual(after === "add" ? ["worktree", "rev-parse"] : ["worktree", "rev-parse", "read-tree"]);
    expect(await readFile(index)).toEqual(before);
    expect(await readdir(target)).toEqual([".git"]);
  }, 30_000);

  it.each([
    ["nova", (target: string) => ["-b", "eleazar/x", target, "abc123"]],
    ["existente", (target: string) => [target, "eleazar/x"]]
  ])("registra travado, grava os arquivos e só então destrava, com branch %s", async (_name, rest) => {
    const target = await temporary("eleazar-stages-");
    const common = await temporary("eleazar-common-");
    const record = join(common, "worktrees", "simulada");
    const settings = ["-c", "core.hooksPath=vazio"];
    const located = [...settings, `--git-dir=${record}`, `--work-tree=${target}`];
    const { signal } = new AbortController();
    const calls: unknown[][] = [];
    const step: GitStep = async (...call) => {
      calls.push(call);
      if (call[1].includes("add")) {
        await mkdir(record, { recursive: true });
        await writeFile(join(record, "gitdir"), `${join(target, ".git")}\n`);
        await writeFile(join(target, ".git"), `gitdir: ${record}\n`);
      }
      return call[1].includes("rev-parse") ? `${common}\n` : "";
    };
    await addWorktree(step, "/repo", [...settings, "worktree", "add", ...rest(target)], signal);
    expect(calls).toEqual([
      ["/repo", [...settings, "worktree", "add", "--no-checkout", "--lock", ...rest(target)]],
      ["/repo", ["rev-parse", "--git-common-dir"], signal, "worktree"],
      [target, [...located, "read-tree", "--no-recurse-submodules", "HEAD"], signal, "worktree"],
      [target, [...located, "checkout-index", "--all", "--index"], signal, "worktree"],
      ["/repo", [...settings, "worktree", "unlock", target]]
    ]);
    expect(addWorktree(step, "/repo", ["worktree", "list"])).toBeNull();
  });

  it("a remoção normal recusa arquivos ignorados e diz quais são", async () => {
    const { service, store, repository } = await fixture();
    await writeFile(join(repository, ".gitignore"), "*.local\n");
    await git(repository, ["add", "."]);
    await git(repository, ["commit", "-m", "ignorados"]);
    const project = service.registerProject({ name: "Repo", path: repository });
    const task = service.createTask({ projectId: project.id, title: "Ignorados", prompt: "Crie" });
    const executor = createExecutor(service, writingRunner("segredo.local"));
    await executor.start(task.id, "codex");
    await vi.waitFor(() => expect(store.getTask(task.id)?.status).toBe("completed"), gitCompletionWait);
    const worktree = store.listTaskWorktrees(task.id)[0]!;
    await expect(service.removeTaskWorktrees(task.id)).rejects.toThrow(/ignorados pelo Git \(segredo\.local\)/);
    expect(await readFile(join(worktree.path, "segredo.local"), "utf8")).toBe("linha\n");
    expect(store.listTaskWorktrees(task.id)).toHaveLength(1);
    await rm(join(worktree.path, "segredo.local"));
    await expect(service.removeTaskWorktrees(task.id)).resolves.toMatchObject({ worktreePath: null });
    expect(existsSync(worktree.path)).toBe(false);
  }, 30_000);

  it("uma sobra de tentativa interrompida é reaproveitada com a base original, não com o HEAD novo", async () => {
    const { store, databasePath, repository, service } = await fixture();
    const project = service.registerProject({ name: "Repo", path: repository });
    const task = service.createTask({ projectId: project.id, title: "Sobra", prompt: "Crie nota.txt" });
    const base = (await git(repository, ["rev-parse", "HEAD"])).trim();
    const dispatch = (fromStatus: "queued" | "failed") => service.dispatch(task.id, { selectedProvider: "codex", reason: "teste", candidates: [], requestedActions: ["create_worktree"], fromStatus });
    const running = await dispatch("queued");
    const [left] = store.listTaskWorktrees(task.id);
    // What a crash between the checkout and the record leaves: the folder and the branch, unknown to the database.
    store.deleteTaskWorktree(task.id, left!.directoryId);
    const legacy = new Database(databasePath);
    legacy.prepare("DELETE FROM task_isolations").run();
    legacy.prepare("UPDATE executions SET status = 'failed', started_at = NULL").run();
    legacy.prepare("UPDATE tasks SET status = 'failed', dispatch_lease = NULL").run();
    legacy.close();
    await git(repository, ["commit", "--allow-empty", "-m", "outro trabalho"]);
    await expect(dispatch("failed")).resolves.toMatchObject({ status: "running", worktreePath: running.worktreePath });
    expect(store.listTaskWorktrees(task.id)).toMatchObject([{ path: left!.path, branch: left!.branch, baseCommit: base }]);
  }, 30_000);

  it("não remove nenhuma pasta quando uma delas tem trabalho sem commit", async () => {
    const { service, store, task, dispatch, finish } = await twoRepositories();
    finish((await dispatch()).dispatchLease!);
    const [first, last] = store.listTaskWorktrees(task.id);
    await writeFile(join(last!.path, "rascunho.txt"), "manter\n");
    await expect(service.removeTaskWorktrees(task.id)).rejects.toThrow("alteracoes sem commit");
    expect([first!.path, last!.path].map((path) => existsSync(path))).toEqual([true, true]);
    expect(store.listTaskWorktrees(task.id)).toHaveLength(2);
    expect(await readFile(join(last!.path, "rascunho.txt"), "utf8")).toBe("manter\n");
  }, 30_000);

  it("uma falha no meio da remoção mantém registrada só a pasta que ainda existe, e o próximo turno recria a outra", async () => {
    const { service, store, task, dispatch, finish } = await twoRepositories();
    finish((await dispatch()).dispatchLease!);
    const recorded = store.listTaskWorktrees(task.id);
    const [first, last] = recorded;
    const remove = store.deleteTaskWorktree.bind(store);
    vi.spyOn(store, "deleteTaskWorktree").mockImplementationOnce((taskId, directoryId) => {
      remove(taskId, directoryId);
      throw new Error("falha simulada");
    });
    await expect(service.removeTaskWorktrees(task.id)).rejects.toThrow("falha simulada");
    expect([first!.path, last!.path].map((path) => existsSync(path))).toEqual([false, true]);
    expect(store.listTaskWorktrees(task.id)).toMatchObject([{ path: last!.path }]);
    expect(store.getTask(task.id)).toMatchObject({ usesWorktree: true, worktreePath: last!.path });

    const running = await dispatch("completed");
    expect(running).toMatchObject({ status: "running" });
    expect(store.listTaskWorktrees(task.id).map(({ path, baseCommit }) => ({ path, baseCommit })))
      .toEqual(recorded.map(({ path, baseCommit }) => ({ path, baseCommit })));
    expect(existsSync(first!.path)).toBe(true);
    finish(running.dispatchLease!);

    // Removed from disk but not from the record: asking again finishes the job.
    vi.spyOn(store, "deleteTaskWorktree").mockImplementationOnce(() => { throw new Error("disco cheio"); });
    await expect(service.removeTaskWorktrees(task.id)).rejects.toThrow("disco cheio");
    expect(store.listTaskWorktrees(task.id)).toHaveLength(2);
    await expect(service.removeTaskWorktrees(task.id)).resolves.toMatchObject({ usesWorktree: false, worktreePath: null });
    expect(store.listTaskIsolations(task.id)).toHaveLength(2);
  }, 40_000);

  it("recusa a tarefa isolada em um host sem worktrees e a removida por uma versao sem registro", async () => {
    const { store, databasePath, task, runner, executor, untouched } = await removedWorktree();
    const withoutWorktrees = createExecutor(createLocalControlRoomService(store), runner);
    await expect(withoutWorktrees.continueTask(task.id, "Continue")).rejects.toMatchObject({ statusCode: 409 });
    const legacy = new Database(databasePath);
    legacy.prepare("DELETE FROM task_isolations").run();
    legacy.close();
    await expect(executor.continueTask(task.id, "Continue")).rejects.toThrow("versao anterior");
    expect(store.getTask(task.id)).toMatchObject({ status: "completed", dispatchLease: null });
    expect(runner.requests).toHaveLength(1);
    await untouched();
  }, 30_000);

  it("ao abrir um banco anterior, registra o isolamento das worktrees existentes", async () => {
    const { service, store, databasePath, repository } = await fixture();
    const project = service.registerProject({ name: "Repo", path: repository });
    const task = service.createTask({ projectId: project.id, title: "Legada", prompt: "Crie nota.txt" });
    await createExecutor(service, writingRunner("nota.txt")).start(task.id, "codex");
    await vi.waitFor(() => expect(store.getTask(task.id)?.status).toBe("completed"), gitCompletionWait);
    const legacy = new Database(databasePath);
    downgradeToUnversioned(legacy);
    legacy.exec("DROP TABLE task_isolations");
    legacy.close();
    const reopened = new SqliteControlRoomStore(databasePath);
    stores.push(reopened);
    expect(reopened.listTaskIsolations(task.id)).toEqual(reopened.listTaskWorktrees(task.id));
    expect(reopened.listTaskIsolations(task.id)).toHaveLength(1);
  });
});

describe("publicacao direta com selecao", () => {
  async function directFixture() {
    const context = await fixture();
    const project = context.service.registerProject({ name: "Direto", path: context.repository, isolation: "direct" });
    const task = context.service.createTask({ projectId: project.id, title: "Direto", prompt: "Crie nota.txt" });
    const executor = createExecutor(context.service, writingRunner("nota.txt"));
    await executor.start(task.id, "codex");
    await vi.waitFor(() => expect(context.store.getTask(task.id)?.status).toBe("completed"), { timeout: 10_000 });
    const actions = new OutboundActionService(context.store, new GitRepositoryPublisher());
    const directoryId = project.directories[0]!.id;
    const branch = (await git(context.repository, ["branch", "--show-current"])).trim();
    const request = (files: string[], title = "📝 docs: publicação") => actions.request(task.id, { kind: "commit", title, body: `[2026-12-01 14:00] Branch: ${branch}`, directoryId, expectedBranch: branch, files });
    return { ...context, task, executor, actions, directoryId, branch, request };
  }

  it("com confirmed, a tela de revisão vale como aprovação: registra e executa o commit em um passo", async () => {
    const { service, repository, task, actions, branch } = await directFixture();
    const server = createControlRoomServer(service, undefined, undefined, actions);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    try {
      const address = server.address(); if (!address || typeof address === "string") throw new Error("Endereco ausente");
      const response = await fetch(`http://127.0.0.1:${address.port}/api/control-room/tasks/${task.id}/actions`, { method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ kind: "commit", title: "📝 docs: nota", expectedBranch: branch, files: ["nota.txt"], confirmed: true }) });
      expect(response.status).toBe(201);
      expect(await response.json()).toMatchObject({ kind: "commit", status: "completed", requestedBy: "local-operator", decidedAt: expect.any(String) });
    } finally { await new Promise<void>((resolve) => server.close(() => resolve())); }
    expect((await git(repository, ["log", "-1", "--format=%s"])).trim()).toBe("📝 docs: nota");
    // The audit trail is the same as a two-step approval.
    expect(actions.list(task.id)).toMatchObject([{ kind: "commit", status: "completed" }]);
  }, 60_000);

  it("resolve a raiz principal da tarefa no servidor sem escolher outro checkout do projeto composto", async () => {
    const { service, store, repository } = await fixture();
    const secondary = (await fixture()).repository;
    const project = service.registerProject({ name: "Composto", isolation: "direct", directories: [{ name: "API", path: repository }, { name: "Web", path: secondary }] });
    const primaryId = project.directories[1]!.id;
    const task = service.createTask({ projectId: project.id, title: "Web", prompt: "Crie nota.txt", targetDirectoryId: primaryId, directoryIds: project.directories.map((directory) => directory.id) });
    service.transitionTask(task.id, "queued", "operator", "scope approved");
    await createExecutor(service, writingRunner("nota.txt")).start(task.id, "codex");
    await vi.waitFor(() => expect(store.getTask(task.id)?.status).toBe("completed"), { timeout: 10_000 });
    const actions = new OutboundActionService(store, new GitRepositoryPublisher());
    const [root] = await actions.directDirectories(task.id);
    expect(root).toMatchObject({ directoryId: primaryId, path: await realpath(secondary) });
    expect(await actions.directDirectories(task.id)).toHaveLength(1);
    const pending = await actions.request(task.id, { kind: "commit", title: "Web", files: ["nota.txt"], expectedBranch: root!.branch });
    expect(pending.targets).toMatchObject([{ directoryId: primaryId }]);
    await actions.decide(pending.id, "reject");
    await expect(actions.request(task.id, { kind: "commit", title: "API", files: ["nota.txt"], expectedBranch: root!.branch, directoryId: project.directories[0]!.id })).rejects.toThrow("somente a pasta principal");
    const legacy = { ...store.getTask(task.id)!, id: `legacy-${task.id}`, targetDirectoryId: null, directoryIds: [] };
    store.createTask(legacy);
    expect(await actions.directDirectories(legacy.id)).toMatchObject([{ directoryId: project.directories[0]!.id }]);
  }, 60_000);

  it("commita apenas caminhos literais aprovados, inclusive novos/excluidos, sem incluir staged alheio", async () => {
    const { repository, service, actions, task, directoryId, branch, request } = await directFixture();
    await git(repository, ["tag", branch]);
    await writeFile(join(repository, "alheio.txt"), "staged alheio\n");
    await git(repository, ["add", "alheio.txt"]);
    const staged = (await git(repository, ["ls-files", "--stage", "alheio.txt"])).trim();
    const unusual = "literal [abc] ç.txt";
    await writeFile(join(repository, unusual), "emoji 📝 e acentuação\n");
    await rm(join(repository, "README.md"));
    const message = formatCommitMessage({ type: "fix", scope: "publicação", summary: "corrige seleção", details: ["Preserva alterações alheias"] }, branch, new Date(2026, 11, 1, 14));
    const before = (await git(repository, ["rev-parse", "HEAD"])).trim();
    const server = createControlRoomServer(service, undefined, undefined, actions);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    let action: Awaited<ReturnType<typeof actions.request>>;
    try {
      const address = server.address(); if (!address || typeof address === "string") throw new Error("Endereco ausente");
      const base = `http://127.0.0.1:${address.port}/api/control-room/tasks/${task.id}`;
      expect(await (await fetch(`${base}/direct-publishing`)).json()).toMatchObject([{ directoryId, branch, files: expect.arrayContaining([unusual, "README.md"]) }]);
      const response = await fetch(`${base}/actions`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ kind: "commit", ...message, expectedBranch: branch, files: [unusual, "README.md"] }) });
      expect(response.status).toBe(201);
      action = await response.json() as typeof action;
    } finally { await new Promise<void>((resolve) => server.close(() => resolve())); }
    expect(action.targets[0]).toMatchObject({ files: [unusual, "README.md"], branch });
    expect((await git(repository, ["rev-parse", "HEAD"])).trim()).toBe(before);
    const completed = await actions.decide(action.id, "approve");
    expect(completed.status).toBe("completed");
    expect((await git(repository, ["log", "-1", "--format=%s%n%n%b"])).trim()).toBe(`${message.title}\n\n${message.body}`);
    expect((await git(repository, ["ls-files", "--stage", "alheio.txt"])).trim()).toBe(staged);
    expect((await git(repository, ["diff-tree", "--no-commit-id", "--name-only", "-r", "-z", "HEAD"])).split("\0").filter(Boolean).sort()).toEqual(["README.md", unusual].sort());
    expect(await readFile(join(repository, "nota.txt"), "utf8")).toBe("linha\n");
    await expect(request([])).rejects.toThrow("Selecione arquivos");
  }, 60_000);

  it("revalida arquivos/HEAD/branch e libera a pasta apos rejeicao ou falha", async () => {
    const { repository, actions, store, task, directoryId, branch, request } = await directFixture();
    const stale = await request(["nota.txt"]);
    expect(store.hasActivePublicationForDirectories([directoryId])).toBe(true);
    await writeFile(join(repository, "nota.txt"), "mudou\n");
    await expect(actions.decide(stale.id, "approve")).resolves.toMatchObject({ status: "failed", result: expect.stringContaining("mudaram") });
    expect(store.hasActivePublicationForDirectories([directoryId])).toBe(false);
    await expect(actions.request(task.id, { kind: "commit", title: "x", directoryId, expectedBranch: "branch-antiga", files: ["nota.txt"] })).rejects.toThrow("branch mudou");
    const changedBranch = await request(["nota.txt"]);
    await git(repository, ["checkout", "-b", "outra"]);
    await expect(actions.decide(changedBranch.id, "approve")).resolves.toMatchObject({ status: "failed" });
    await git(repository, ["checkout", branch]);
    const rejected = await request(["nota.txt"]);
    await actions.decide(rejected.id, "reject");
    expect(store.hasActivePublicationForDirectories([directoryId])).toBe(false);
    const changedHead = await request(["nota.txt"]);
    await git(repository, ["commit", "--allow-empty", "-m", "outro trabalho"]);
    await expect(actions.decide(changedHead.id, "approve")).resolves.toMatchObject({ status: "failed" });
    await git(repository, ["checkout", "--detach"]);
    await expect(actions.directDirectories(task.id)).resolves.toMatchObject([{ error: expect.stringContaining("HEAD destacado") }]);
    await git(repository, ["checkout", branch]);
    await writeFile(join(repository, ".git", "MERGE_HEAD"), (await git(repository, ["rev-parse", "HEAD"])).trim());
    await expect(request(["nota.txt"])).rejects.toThrow("merge, rebase ou cherry-pick");
    await rm(join(repository, ".git", "MERGE_HEAD"));
  }, 60_000);

  it("mantem hooks e registra divergencia de arvore sem habilitar push", async () => {
    const { repository, actions, store, task, directoryId, branch, request } = await directFixture();
    await writeFile(join(repository, "alheio.txt"), "staged\n");
    await git(repository, ["add", "alheio.txt"]);
    const staged = (await git(repository, ["ls-files", "--stage", "alheio.txt"])).trim();
    await writeFile(join(repository, ".git", "hooks", "pre-commit"), "#!/bin/sh\nexit 1\n", { mode: 0o755 });
    await expect(actions.decide((await request(["nota.txt"])).id, "approve")).resolves.toMatchObject({ status: "failed" });
    expect((await git(repository, ["ls-files", "--stage", "nota.txt"])).trim()).toBe("");
    expect((await git(repository, ["ls-files", "--stage", "alheio.txt"])).trim()).toBe(staged);
    await writeFile(join(repository, ".git", "hooks", "pre-commit"), "#!/bin/sh\nprintf 'hook\\n' > hook.txt\ngit add -- hook.txt\n", { mode: 0o755 });
    const action = await request(["nota.txt"]);
    const failed = await actions.decide(action.id, "approve");
    expect(failed).toMatchObject({ status: "failed", result: expect.stringContaining("Commit ") });
    expect(failed.result).toContain("push automatico foi bloqueado");
    expect(store.hasActivePublicationForDirectories([directoryId])).toBe(false);
    await expect(actions.request(task.id, { kind: "push", directoryId, expectedBranch: branch })).rejects.toThrow("ultimo commit aprovado");
  }, 60_000);

  it("bloqueia novo dispatch e outra publicacao no checkout compartilhado, inclusive pasta pai", async () => {
    const { repository, service, actions, store, executor, task, directoryId, request } = await directFixture();
    const parent = service.registerProject({ name: "Pai", path: join(repository, ".."), isolation: "direct" });
    expect(store.hasActivePublicationForDirectories(parent.directories.map((item) => item.id))).toBe(false);
    const pending = await request(["nota.txt"]);
    expect(store.hasActivePublicationForDirectories(parent.directories.map((item) => item.id))).toBe(true);
    await expect(executor.continueTask(task.id, "Continue")).rejects.toThrow();
    expect(store.getTask(task.id)?.dispatchLease).toBeNull();
    await expect(request(["nota.txt"])).rejects.toThrow("publicacao ocupa");
    await actions.decide(pending.id, "reject");
    await executor.continueTask(task.id, "Continue");
    await vi.waitFor(() => expect(store.getTask(task.id)?.status).toBe("completed"), { timeout: 10_000 });
    expect(store.hasActiveDispatchForDirectories([directoryId])).toBe(false);
  }, 60_000);

  it("push envia somente o commit aprovado quando o remoto esta no pai e bloqueia remoto ausente/atrasado", async () => {
    const { repository, actions, task, directoryId, branch, request } = await directFixture();
    const remote = await temporary("eleazar-direct-remote-");
    await git(remote, ["init", "--bare"]); await git(repository, ["remote", "add", "origin", remote]);
    await git(repository, ["config", "push.followTags", "true"]);
    await git(repository, ["tag", "-a", "-m", "tag de outro trabalho", "alheia"]);
    const commit = await actions.decide((await request(["nota.txt"])).id, "approve");
    expect(commit.status).toBe("completed");
    const push = () => actions.request(task.id, { kind: "push", directoryId, expectedBranch: branch });
    await expect(actions.decide((await push()).id, "approve")).resolves.toMatchObject({ status: "failed", result: expect.stringContaining("branch remota deve existir") });
    await git(repository, ["push", "--no-follow-tags", "origin", `HEAD^:refs/heads/${branch}`]);
    await expect(actions.decide((await push()).id, "approve")).resolves.toMatchObject({ status: "completed" });
    expect((await git(remote, ["rev-parse", `refs/heads/${branch}`])).trim()).toBe(commit.targets[0]!.direct!.commit);
    expect((await git(remote, ["tag", "--list"])).trim()).toBe("");
    await git(repository, ["commit", "--allow-empty", "-m", "alheio"]);
    await expect(push()).rejects.toThrow("sem commits posteriores");
  }, 60_000);
});

describe("acoes de saida com aprovacao", () => {
  it("commita somente os arquivos selecionados na worktree e preserva o staged alheio", async () => {
    const { service, store, repository } = await fixture();
    const project = service.registerProject({ name: "Repo", path: repository });
    const task = service.createTask({ projectId: project.id, title: "Selecionar", prompt: "Crie nota.txt" });
    const executor = createExecutor(service, writingRunner("nota.txt"));
    await executor.start(task.id, "codex");
    await vi.waitFor(() => expect(store.getTask(task.id)?.status).toBe("completed"), gitCompletionWait);
    const worktree = store.listTaskWorktrees(task.id)[0]!;
    await writeFile(join(worktree.path, "alheio.txt"), "fora do commit");
    await git(worktree.path, ["add", "alheio.txt"]);
    const actions = new OutboundActionService(store, new GitRepositoryPublisher());
    expect(await actions.worktreeCommitFiles(task.id)).toMatchObject([{ files: ["alheio.txt", "nota.txt"] }]);
    const request = (files: string[]) => actions.request(task.id, { kind: "commit", title: "Seleciona nota", filesByDirectory: { [worktree.directoryId]: files } });
    await expect(request([])).rejects.toThrow("Nao ha alteracoes");
    await expect(request(["README.md"])).rejects.toThrow("arquivos selecionados mudaram");
    const action = await request(["nota.txt"]);
    expect(action.targets).toMatchObject([{ changedFiles: 1, files: ["nota.txt"] }]);
    expect(await actions.decide(action.id, "approve")).toMatchObject({ status: "completed" });
    expect((await git(worktree.path, ["diff-tree", "--no-commit-id", "--name-only", "-r", "HEAD"])).trim()).toBe("nota.txt");
    expect((await git(worktree.path, ["diff", "--cached", "--name-only"])).trim()).toBe("alheio.txt");
  });

  it("so cria o commit e envia a branch depois da aprovacao do operador", async () => {
    const { service, store, repository } = await fixture();
    const remote = await temporary("eleazar-remote-");
    await git(remote, ["init", "--bare"]);
    await git(repository, ["remote", "add", "origin", remote]);
    const project = service.registerProject({ name: "Repo", path: repository });
    const task = service.createTask({ projectId: project.id, title: "Publicar", prompt: "Crie nota.txt" });
    const executor = createExecutor(service, writingRunner("nota.txt"));
    await executor.start(task.id, "codex");
    await vi.waitFor(() => expect(store.getTask(task.id)?.status).toBe("completed"), gitCompletionWait);
    const [worktree] = store.listTaskWorktrees(task.id);
    const actions = new OutboundActionService(store, new GitRepositoryPublisher());

    await expect(actions.request(task.id, { kind: "push" })).rejects.toThrow("faca o commit primeiro");
    await expect(actions.request(task.id, { kind: "commit" })).rejects.toThrow("mensagem do commit");
    const commit = await actions.request(task.id, { kind: "commit", title: "Adiciona nota", body: "Detalhe" });
    expect(commit).toMatchObject({ status: "pending", targets: [{ changedFiles: 1, files: ["nota.txt"], commitsAhead: 0, branch: worktree!.branch }] });
    expect((await git(worktree!.path, ["rev-list", "--count", "HEAD"])).trim()).toBe("1");
    await expect(actions.request(task.id, { kind: "commit", title: "outro" })).rejects.toThrow("aguardando decisao");

    await expect(actions.decide(commit.id, "approve")).resolves.toMatchObject({ status: "completed", result: expect.stringContaining("commit ") });
    expect((await git(worktree!.path, ["log", "-1", "--format=%s%n%b"])).trim()).toBe("Adiciona nota\nDetalhe");
    await expect(actions.decide(commit.id, "approve")).rejects.toThrow("ja foi decidida");

    const rejected = await actions.request(task.id, { kind: "push" });
    await expect(actions.decide(rejected.id, "reject")).resolves.toMatchObject({ status: "rejected" });
    await expect(git(remote, ["rev-parse", "--verify", `refs/heads/${worktree!.branch}`])).rejects.toThrow();

    const push = await actions.request(task.id, { kind: "push" });
    expect(push.targets).toMatchObject([{ commitsAhead: 1, remote }]);
    await expect(actions.decide(push.id, "approve")).resolves.toMatchObject({ status: "completed" });
    expect((await git(remote, ["rev-parse", "--verify", `refs/heads/${worktree!.branch}`])).trim()).toMatch(/^[0-9a-f]{40}$/);
    expect(service.snapshot().actions.map((action) => action.status)).toEqual(["completed", "rejected", "completed"]);
  });

  it("nao age enquanto o agente trabalha e registra a falha sem expor credenciais", async () => {
    const { service, store, repository } = await fixture();
    const project = service.registerProject({ name: "Repo", path: repository });
    const task = service.createTask({ projectId: project.id, title: "PR", prompt: "Crie nota.txt" });
    const runner = writingRunner("nota.txt", true);
    const executor = createExecutor(service, runner);
    await executor.start(task.id, "codex");
    const calls: string[][] = [];
    const publisher = new GitRepositoryPublisher(async (command, args) => {
      calls.push([command, ...args]);
      if (command === "gh") return { exitCode: 1, stdout: "", stderr: "fatal: https://user:segredo@example.invalid/repo.git recusou", durationMs: 1, timedOut: false };
      const stdout = args[0] === "remote" ? "https://user:segredo@example.invalid/repo.git\n" : args[0] === "rev-list" ? "2\n" : "";
      return { exitCode: 0, stdout, stderr: "", durationMs: 1, timedOut: false };
    });
    const actions = new OutboundActionService(store, publisher);
    await expect(actions.request(task.id, { kind: "pull_request", title: "Abrir" })).rejects.toThrow("em execucao");
    runner.release();
    await vi.waitFor(() => expect(store.getTask(task.id)?.status).toBe("completed"), gitCompletionWait);

    const request = await actions.request(task.id, { kind: "pull_request", title: "Abrir PR", body: "Corpo" });
    expect(request.targets[0]).toMatchObject({ remote: "https://example.invalid/repo.git", commitsAhead: 2 });
    const decided = await actions.decide(request.id, "approve");
    expect(decided).toMatchObject({ status: "failed" });
    expect(decided.result).toContain("recusou");
    expect(JSON.stringify(store.listOutboundActions(task.id))).not.toContain("segredo");
    expect(calls.at(-1)).toEqual(["gh", "pr", "create", "--head", store.listTaskWorktrees(task.id)[0]!.branch, "--title", "Abrir PR", "--body", "Corpo"]);
    expect(withoutCredentials("ssh://git@host/x e https://a:b@host/y")).toBe("ssh://host/x e https://host/y");
  });
});

async function temporary(prefix: string): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), prefix));
  temporaryDirectories.push(directory);
  return directory;
}

async function fixture() {
  const home = await temporary("eleazar-task-worktrees-");
  const repository = await temporary("eleazar-task-repo-");
  await git(repository, ["init"]);
  await git(repository, ["config", "user.email", "test@example.invalid"]);
  await git(repository, ["config", "user.name", "Eleazar Test"]);
  await git(repository, ["config", "commit.gpgsign", "false"]);
  await writeFile(join(repository, "README.md"), "inicial\n");
  await git(repository, ["add", "."]);
  await git(repository, ["commit", "-m", "initial"]);
  const databasePath = join(home, "control-room.sqlite");
  const store = new SqliteControlRoomStore(databasePath);
  stores.push(store);
  return { store, databasePath, repository, service: createLocalControlRoomService(store, { worktreeRoot: join(home, "worktrees") }) };
}

/** Deterministic stand-in for a provider: appends a line to `file` in the directory it was sent to. */
function writingRunner(file: string, blocked = false) {
  const route: RouteDecision = { taskKind: "implementation", selected: "codex",
    candidates: [{ provider: "codex", score: 100, reasons: ["teste"], health: { provider: "codex", available: true, authenticated: true, detail: "teste" } }] };
  const requests: AgentRunRequest[] = [];
  let release = () => {};
  const gate = blocked ? new Promise<void>((resolve) => { release = resolve; }) : Promise.resolve();
  if (blocked) releaseRunners.push(release);
  const runner: ControlRoomTaskRunner & { requests: AgentRunRequest[]; release(): void } = {
    requests,
    release: () => release(),
    router: { route: async () => route },
    run: async (request: AgentRunRequest, _preferred?: ProviderName) => {
      requests.push(request);
      await gate;
      const path = join(request.cwd, file);
      await writeFile(path, `${existsSync(path) ? await readFile(path, "utf8") : ""}linha\n`);
      const result: AgentRunResult = { provider: "codex", status: "success", response: "feito", durationMs: 1 };
      return { route, result };
    }
  };
  return runner;
}

async function git(cwd: string, args: string[]): Promise<string> {
  const result = await runProcess("git", args, { cwd, timeoutMs: 20_000 });
  if (result.exitCode !== 0) throw new Error(result.stderr || `git ${args.join(" ")} falhou`);
  return result.stdout;
}
