import { mkdir, mkdtemp, readFile, realpath, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it, vi } from "vitest";
import { AcpConversationAgent } from "../src/adapters/acp-conversation-agent.js";
import { ClaudeAcpClient } from "../src/adapters/claude-acp.js";
import { runGit } from "../src/adapters/git-runner.js";
import { createConversationService } from "../src/control-room/conversations.js";
import { createControlRoomServer } from "../src/control-room/local-api.js";
import { createLocalControlRoomService } from "../src/control-room/local-service.js";
import { ProjectAreas } from "../src/control-room/project-areas.js";
import { ControlRoomTaskExecutor } from "../src/control-room/task-executor.js";
import type { AgentAdapter, AgentRunRequest } from "../src/core/contracts.js";
import { Orchestrator } from "../src/core/orchestrator.js";
import { SqliteControlRoomStore } from "../src/persistence/sqlite-control-room-store.js";
import { registryOf } from "./helpers.js";

it("executes an approved proposal and resumes in the same Area after a backend restart", async () => {
  const home = await mkdtemp(join(await realpath(tmpdir()), "eleazar-area-execution-"));
  const root = join(home, "project");
  const dbPath = join(home, "state.sqlite");
  let store = new SqliteControlRoomStore(dbPath);
  const worktreeRoot = join(home, ".eleazar", "worktrees");
  const requests: AgentRunRequest[] = [];
  let failNext = false;
  const adapter: AgentAdapter = {
    provider: "claude", supportedTasks: new Set(["unknown", "implementation"]),
    health: async () => ({ provider: "claude", available: true, authenticated: true, detail: "fake" }),
    run: async (request) => {
      requests.push(request);
      request.assertAreaScope?.();
      if (failNext) { failNext = false; return { provider: "claude", response: "", status: "error", durationMs: 1, error: "interrupted" }; }
      await writeFile(join(request.cwd, "file.txt"), "edited");
      await writeFile(join(request.cwd, "new.txt"), "new scoped content\n");
      return { provider: "claude", response: "ok", status: "success", durationMs: 1, sessionId: "provider-session" };
    }
  };
  const registry = registryOf([adapter]);
  const orchestrator = new Orchestrator(registry);
  let server: ReturnType<typeof createControlRoomServer> | undefined;
  try {
    await mkdir(join(root, "alpha"), { recursive: true });
    await mkdir(join(root, "beta"));
    await writeFile(join(root, "alpha", "file.txt"), "original");
    await writeFile(join(root, "beta", "sibling.txt"), "other scope");
    const hooks = join(home, "hooks"); await mkdir(hooks);
    const git = (...args: string[]) => runGit(root, ["-c", `core.hooksPath=${hooks}`, "-c", "commit.gpgSign=false",
      "-c", "user.name=Eleazar Test", "-c", "user.email=test@example.invalid", ...args]);
    await git("init", "--template=");
    await git("add", "--", "alpha/file.txt", "beta/sibling.txt");
    await git("commit", "-m", "fixture");
    let service = createLocalControlRoomService(store, { worktreeRoot });
    const project = service.registerProject({ name: "Projeto inteiro", path: root });
    service.setProjectAutoDelegate(project.id, true);
    const directoryId = project.directories[0]!.id;
    const a = new ProjectAreas(service).create(project.id, directoryId, "alpha", "Alpha");
    const b = new ProjectAreas(service).create(project.id, directoryId, "beta", "Beta");
    const ref = { ...(await new ProjectAreas(service).files(project.id, a.id, "")).entries[0], areaId: a.id, projectId: project.id, directoryId };
    const reply = JSON.stringify({ reply: "Sugestões", proposals: [
      { projectId: project.id, targetDirectoryId: directoryId, directoryIds: [directoryId], title: "Tarefa de Área", prompt: "Editar file.txt", agent: "auto" },
      { projectId: project.id, targetDirectoryId: "unregistered", title: "Other", prompt: "Ignored", agent: "auto" }
    ] });
    const conversationRun = vi.fn(async () => ({ provider: "claude", response: reply, status: "success" as const, durationMs: 1 }));
    const executor = new ControlRoomTaskExecutor(service, orchestrator, registry);
    const conversations = createConversationService(store, service, registry, new AcpConversationAgent(() => ({ run: conversationRun })), executor);
    server = createControlRoomServer(service, executor, undefined, undefined, undefined, undefined, undefined, undefined, conversations);
    const api = server;
    await new Promise<void>((resolve) => api.listen(0, "127.0.0.1", resolve));
    const base = `http://127.0.0.1:${(api.address() as { port: number }).port}/api/control-room`;
    const post = (path: string, body: object) => fetch(base + path, {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body)
    });
    const c = conversations.create({ projectId: project.id, areaId: a.id });
    expect((await post(`/conversations/${c.id}/messages`, { text: "Editar", mode: "coordinator" })).status).toBe(202);
    await vi.waitFor(() => expect(conversations.isActive(c.id)).toBe(false));
    expect(requests).toHaveLength(0);
    expect((await post(`/conversations/${c.id}/messages`, { text: "Editar", mode: "coordinator", references: [ref] })).status).toBe(202);
    await vi.waitFor(() => expect(conversations.isActive(c.id)).toBe(false));
    const proposals = conversations.get(c.id).messages.at(-1)!.proposals;
    expect(proposals).toMatchObject([{ areaId: a.id, agent: "claude", status: "proposed" }]);
    expect(requests).toHaveLength(0);
    const action = `/conversations/${c.id}/proposals/${proposals[0]!.id}`;
    expect((await post(action + "/execute", { provider: "codex" })).status).toBe(409);
    expect((await post(action + "/execute", { areaId: b.id })).status).toBe(400);
    const other = service.createTask({ projectId: project.id, areaId: b.id, title: "Beta", prompt: "Beta" });
    expect((await post(action + "/link", { taskId: other.id })).status).toBe(409);
    const launched = await post(action + "/execute", {});
    expect(launched.status, await launched.clone().text()).toBe(201);
    const { task } = await launched.json() as { task: { id: string; areaId: string } };
    expect(task.areaId).toBe(a.id);
    await vi.waitFor(() => expect(["completed", "failed"]).toContain(store.getTask(task.id)?.status), { timeout: 10_000 });
    expect(store.getTask(task.id)?.status, store.listExecutions(task.id)[0]?.summary ?? "").toBe("completed");
    const [worktree] = store.listTaskWorktrees(task.id);
    expect(worktree).toBeDefined();
    const cwd = await realpath(join(worktree!.path, "alpha"));
    expect(requests[0]).toMatchObject({ cwd, additionalDirectories: [] });
    expect(requests[0]?.prompt).toContain("file.txt");
    expect(requests[0]?.prompt).not.toContain("sibling.txt");
    expect(requests[0]?.prompt).not.toContain("Projeto inteiro");
    expect(await readFile(join(cwd, "file.txt"), "utf8")).toBe("edited");
    expect(await readFile(join(root, "alpha", "file.txt"), "utf8")).toBe("original");
    expect(await readFile(join(worktree!.path, "beta", "sibling.txt"), "utf8")).toBe("other scope");
    expect((await fetch(base + `/tasks/${task.id}/files/roots`)).status).toBe(409);
    const areaTasks = await (await fetch(base + `/projects/${project.id}/areas/${a.id}/tasks`)).json();
    expect(areaTasks).toMatchObject({ tasks: [{ id: task.id, areaId: a.id }], runs: [{ taskId: task.id, status: "completed" }] });
    expect(areaTasks.runs[0]).not.toHaveProperty("output");
    const firstRunId = store.listExecutions(task.id)[0]!.id;
    const firstFiles = store.listExecutionFiles(firstRunId);
    const tracked = firstFiles.find((entry) => entry.path === "alpha/file.txt")!;
    const added = firstFiles.find((entry) => entry.path === "alpha/new.txt")!;
    const review = (fileId: string) => fetch(base + `/tasks/${task.id}/area-review/${firstRunId}/${encodeURIComponent(fileId)}`);
    expect(await (await review(tracked.id)).json()).toMatchObject({ path: "file.txt", diff: expect.stringMatching(/-original[\s\S]*\+edited/u), base: "worktree" });
    expect(await (await review(added.id)).json()).toMatchObject({ path: "new.txt", diff: expect.stringContaining("+new scoped content") });
    expect((await review("unregistered")).status).toBe(404);
    expect((await readFile(join(root, "beta", "sibling.txt"), "utf8"))).toBe("other scope");
    expect(await (await fetch(base + `/projects/${project.id}/areas/${b.id}/tasks`)).json()).toMatchObject({
      tasks: [{ id: other.id, areaId: b.id }], runs: []
    });
    expect(await (await fetch(base + `/tasks?projectId=${project.id}&areaId=${b.id}`)).json()).toMatchObject([{ id: other.id }]);
    const normal = service.createTask({ projectId: project.id, title: "Normal", prompt: "Normal" });
    await expect(executor.start(normal.id, "claude", undefined, "provider-session")).rejects.toThrow("Sessao ACP");
    await new Promise<void>((resolve) => api.close(() => resolve()));
    server = undefined;
    store.close();
    store = new SqliteControlRoomStore(dbPath);
    service = createLocalControlRoomService(store, { worktreeRoot });
    const restarted = new ControlRoomTaskExecutor(service, orchestrator, registry);
    expect(store.getTask(task.id)?.areaId).toBe(a.id);
    await expect(restarted.continueTask(task.id, "Continue", "codex")).rejects.toThrow("provedor ACP compatível");
    failNext = true;
    await restarted.continueTask(task.id, "Continue");
    await vi.waitFor(() => expect(store.getTask(task.id)?.status).toBe("failed"), { timeout: 5_000 });
    await restarted.resume(task.id);
    await vi.waitFor(() => expect(store.getTask(task.id)?.status).toBe("completed"), { timeout: 5_000 });
    expect(requests).toHaveLength(3);
    for (const request of requests) {
      expect(request).toMatchObject({ cwd, additionalDirectories: [] });
      expect(request).not.toHaveProperty("sessionId");
    }
    await rename(cwd, join(worktree!.path, "previous-alpha")); await mkdir(cwd);
    await restarted.continueTask(task.id, "Continue");
    await vi.waitFor(() => expect(store.getTask(task.id)?.status).toBe("failed"), { timeout: 5_000 });
    expect(store.listExecutions(task.id)[0]?.summary).toContain("mudou");
    expect(requests).toHaveLength(3);
    await rename(join(root, "alpha"), join(root, "previous-alpha")); await mkdir(join(root, "alpha"));
    await expect(restarted.continueTask(task.id, "Continue")).rejects.toThrow("mudou");
    expect(requests).toHaveLength(3);
  } finally {
    if (server?.listening) await new Promise<void>((resolve) => server!.close(() => resolve()));
    store.close();
    await rm(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 150 });
  }
}, 30_000);

it("limits Claude's ACP permissions to the Area's known file operations", async () => {
  const home = await mkdtemp(join(await realpath(tmpdir()), "eleazar-area-acp-"));
  try {
    const cwd = join(home, "area");
    await mkdir(cwd);
    const inside = join(cwd, "allowed.txt");
    const outside = join(home, "separate.txt");
    const secret = join(cwd, ".env");
    await writeFile(inside, "synthetic"); await writeFile(outside, "synthetic"); await writeFile(secret, "synthetic");
    const client = new ClaudeAcpClient({ entryPath: fileURLToPath(new URL("./fixtures/fake-claude-acp-agent.mjs", import.meta.url)),
      resolveRuntime: async () => ({ path: process.execPath, version: "test", source: "user" }) });
    const read = (path: string) => ({ name: "Read", kind: "read", rawInput: { file_path: path }, locations: [{ path }] });
    const turns = [read(inside), read(outside), read(secret), { name: "Grep", kind: "search", locations: [{ path: inside }] }];
    const prompt = "POLICY_REQUESTS\n" + JSON.stringify({ requests: turns.map((tool) => ({ tool })) });
    const run = await client.run({ cwd, editPolicy: "scope", assertAreaScope() {}, prompt });
    expect(run.status, run.error).toBe("success");
    expect(JSON.parse(run.response)).toEqual([{ outcome: "selected", optionId: "once" }, ...Array.from({ length: 3 }, () => ({ outcome: "cancelled" }))]);
    expect((await client.run({ cwd, editPolicy: "scope", assertAreaScope() {}, sessionId: "session", prompt })).status).toBe("error");
  } finally { await rm(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 150 }); }
}, 15_000);
