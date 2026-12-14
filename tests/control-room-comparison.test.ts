import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import type { ProviderName } from "../src/core/contracts.js";
import { ControlRoomService, type WorktreeProvisioner } from "../src/core/control-room-service.js";
import type { ControlRoomTask, LocalProject, TaskWorktree } from "../src/core/control-room.js";
import { ControlRoomTaskExecutor, type ControlRoomTaskRunner } from "../src/control-room/task-executor.js";
import { GitChangeCollector } from "../src/control-room/git-change-collector.js";
import { SqliteControlRoomStore } from "../src/persistence/sqlite-control-room-store.js";
import { Router } from "../src/core/router.js";
import { acpRegistry } from "./helpers.js";

const temporaryDirectories: string[] = [];
afterEach(async () => { await Promise.all(temporaryDirectories.splice(0).map((path) => rm(path, { recursive: true, force: true }))); });

class FakeWorktrees implements WorktreeProvisioner {
  async prepare(_project: LocalProject, task: ControlRoomTask): Promise<TaskWorktree[]> {
    return [{ taskId: task.id, directoryId: task.targetDirectoryId!, path: join(tmpdir(), `wt-${task.id}`), branch: `eleazar/${task.id}`, baseCommit: null, createdAt: "now" }];
  }
}

const echoRun: ControlRoomTaskRunner["run"] = async (_request, provider = "codex") => ({
  route: { taskKind: "implementation", selected: provider, candidates: [] },
  result: { provider, status: "success", response: `feito por ${provider}`, durationMs: 1 }
});

async function fixture(isolation: "worktree" | "direct" = "worktree", exhausted?: ProviderName) {
  const home = await mkdtemp(join(tmpdir(), "eleazar-comparison-")); temporaryDirectories.push(home);
  const repository = join(home, "repo");
  await import("node:fs/promises").then(({ mkdir }) => mkdir(repository));
  await writeFile(join(repository, ".git"), "gitdir: ../metadata");
  const store = new SqliteControlRoomStore(join(home, ".eleazar", "control-room.sqlite"));
  const service = new ControlRoomService(store, new FakeWorktrees(), { useWorktrees: true });
  const project = service.registerProject({ name: "Repo", path: repository, isolation });
  const changes = new GitChangeCollector();
  vi.spyOn(changes, "capture").mockResolvedValue({ collect: async () => ({ files: [], warnings: [] }) } as unknown as Awaited<ReturnType<GitChangeCollector["capture"]>>);
  const registry = acpRegistry();
  const router = new Router(registry);
  router.useQuota((provider) => provider === exhausted ? { usedPercent: 100, source: "budget" } : null);
  const executor = new ControlRoomTaskExecutor(service, { router, run: echoRun }, registry, changes);
  return { store, service, project, executor };
}

describe("Comparacao entre agentes", () => {
  it("roda o mesmo pedido com dois agentes, cada um na propria branch, e guarda a versao escolhida", async () => {
    const { store, service, project, executor } = await fixture();
    try {
      const started = await executor.startComparison({ projectId: project.id, title: "Corrigir login", prompt: "Corrija o login" }, ["codex", "claude"]);
      expect(started.errors).toEqual([]);
      expect(started.tasks.map((task) => task.title)).toEqual(["Corrigir login · Codex", "Corrigir login · Claude Code"]);
      expect(new Set(started.tasks.map((task) => task.comparisonId)).size).toBe(1);
      for (const task of started.tasks) await vi.waitFor(() => expect(store.getTask(task.id)?.status).toBe("completed"));
      const [first, second] = started.tasks;
      expect(store.getTask(first!.id)?.branch).not.toBe(store.getTask(second!.id)?.branch);
      expect(store.listExecutions(second!.id)).toMatchObject([{ provider: "claude", summary: "feito por claude" }]);
      expect(service.listComparison(started.comparisonId).map((task) => task.id)).toEqual([first!.id, second!.id]);

      service.chooseComparisonAttempt(first!.id);
      expect(store.getTask(first!.id)?.status).toBe("completed");
      expect(store.getTask(second!.id)?.status).toBe("cancelled");
    } finally { store.close(); }
  });

  it("recusa a tentativa com cota esgotada e executa o outro provedor", async () => {
    const { store, project, executor } = await fixture("worktree", "codex");
    try {
      const { tasks, errors } = await executor.startComparison(
        { projectId: project.id, title: "Revisar", prompt: "Revise o projeto" }, ["codex", "claude"]
      );
      expect(errors).toEqual([{ taskId: tasks[0]!.id, provider: "codex", error: expect.stringContaining("cota esgotada") }]);
      expect(store.listExecutions(tasks[0]!.id)).toEqual([]);
      await vi.waitFor(() => expect(store.getTask(tasks[1]!.id)?.status).toBe("completed"));
    } finally { store.close(); }
  });

  it("recusa comparar sem worktree ou com o mesmo provedor duas vezes", async () => {
    const direct = await fixture("direct");
    try {
      await expect(direct.executor.startComparison({ projectId: direct.project.id, title: "T", prompt: "P" }, ["codex", "claude"])).rejects.toThrow("worktree");
      await expect(direct.executor.startComparison({ projectId: direct.project.id, title: "T", prompt: "P" }, ["codex", "codex"])).rejects.toThrow("provedores diferentes");
      expect(direct.store.listTasks()).toEqual([]);
    } finally { direct.store.close(); }
  });
});
