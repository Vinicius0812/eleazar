import { mkdir, mkdtemp, rename, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ClaudeAcpClient } from "../src/adapters/claude-acp.js";
import { Orchestrator } from "../src/core/orchestrator.js";
import type { AgentAdapter, AgentRunRequest } from "../src/core/contracts.js";
import { registryOf } from "./helpers.js";
import { createLocalControlRoomService } from "../src/control-room/local-service.js";
import { ControlRoomTaskExecutor } from "../src/control-room/task-executor.js";
import { createControlRoomServer } from "../src/control-room/local-api.js";
import { SqliteControlRoomStore } from "../src/persistence/sqlite-control-room-store.js";

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0)) await cleanup(); });
async function fixture() {
  const home = await mkdtemp(join(tmpdir(), "eleazar-turn-policy-")); const root = join(home, "project"); await mkdir(root);
  const path = join(root, "sample.ts"); await writeFile(path, "old");
  const store = new SqliteControlRoomStore(join(home, "state.sqlite"));
  cleanups.push(async () => { store.close(); await rm(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); });
  const service = createLocalControlRoomService(store);
  const project = service.registerProject({ name: "Test", path: root, isolation: "direct" });
  const tool = { name: "Write", kind: "edit", rawInput: { file_path: path, content: "PRIVATE_TOOL_INPUT" }, locations: [{ path }] };
  const prompt = "POLICY_REQUESTS\n" + JSON.stringify({ requests: [{ tool }, { tool }] });
  const task = service.createTask({ projectId: project.id, title: "Test", prompt, kind: "implementation" });
  const client = new ClaudeAcpClient({ entryPath: fileURLToPath(new URL("./fixtures/fake-claude-acp-agent.mjs", import.meta.url)), resolveRuntime: async () => ({ path: process.execPath, version: "2.1.322", source: "user" }) });
  let failNext = false;
  const requests: AgentRunRequest[] = [];
  const adapter: AgentAdapter = { provider: "claude", supportedTasks: new Set(["implementation"]), health: async () => ({ provider: "claude", available: true, authenticated: true, detail: "fake" }),
    catalog: async () => ({ runtime: { path: process.execPath, version: "fake", source: "fake" }, protocolVersion: 1, settings: [], models: [], defaultModel: null, capabilities: { loadSession: true } }),
    run: async (request) => { requests.push(request); const result = await client.run(request); if (failNext) { failNext = false; return { ...result, status: "error", error: "interrupção simulada" }; } return result; } };
  const registry = registryOf([adapter]); const orchestrator = new Orchestrator(registry);
  const executor = new ControlRoomTaskExecutor(service, orchestrator, registry);
  async function settled() { await vi.waitFor(() => expect(["completed", "failed"]).toContain(store.getTask(task.id)?.status), { timeout: 10_000 }); const run = store.listExecutions(task.id)[0]!; await vi.waitFor(() => expect(executor.isActive(run.id)).toBe(false)); return run; }
  return { home, root, path, store, service, project, task, prompt, executor, requests, settled, failNext: () => { failNext = true; } };
}

describe("Scoped edit execution", () => {
  it("audits exactly one host policy per turn, keeps manual decisions individual and resets follow-up/resume", async () => {
    const f = await fixture();
    await f.executor.start(f.task.id, "claude"); const first = await f.settled();
    const events = f.store.listExecutionEvents(first.id);
    expect(events.filter((event) => event.kind === "edit_policy")).toHaveLength(1);
    expect(events.filter((event) => event.kind === "permission_auto_decision")).toHaveLength(2);
    expect(f.store.listExecutionPermissions(first.id)).toEqual([]);
    expect(JSON.stringify(events)).not.toContain("PRIVATE_TOOL_INPUT");
    expect(f.requests[0]?.editPolicy).toBe("scope");

    await f.executor.continueTask(f.task.id, f.prompt, undefined, undefined, "review"); const review = f.store.listExecutions(f.task.id)[0]!;
    for (let count = 0; count < 2; count += 1) {
      await vi.waitFor(() => expect(f.store.listExecutionPermissions(review.id).filter((permission) => permission.status === "pending")).toHaveLength(1), { timeout: 5_000 });
      const permission = f.store.listExecutionPermissions(review.id).find((permission) => permission.status === "pending")!;
      f.executor.respondPermission(review.id, permission.id, "once");
    }
    await f.settled();
    expect(f.requests.at(-1)).toMatchObject({ editPolicy: "review", sessionId: "claude-session" });
    expect(f.store.listExecutionPermissions(review.id)).toHaveLength(2);
    expect(f.store.listExecutionEvents(review.id).filter((event) => event.kind === "permission_auto_decision")).toHaveLength(0);
    expect(f.store.listExecutionEvents(review.id).filter((event) => event.kind === "edit_policy")).toHaveLength(1);

    f.failNext(); await f.executor.continueTask(f.task.id, f.prompt); await f.settled();
    expect(f.requests.at(-1)?.editPolicy).toBe("scope");
    await f.executor.resume(f.task.id); const resumed = await f.settled();
    expect(f.requests.at(-1)?.editPolicy).toBe("scope");
    expect(f.requests.at(-1)?.sessionId).toBe("claude-session");
    // This stateless fixture's resume emits its legacy Write title without raw metadata: deny it.
    expect(f.store.listExecutionEvents(resumed.id).filter((event) => event.kind === "permission_auto_decision")).toMatchObject([{ payload: { mode: "scope", decision: "denied" } }]);
    expect(f.store.listExecutionEvents(resumed.id).filter((event) => event.kind === "edit_policy")).toHaveLength(1);
  });

  it("rejects scope expansion and unknown policies on every execution route before dispatch", async () => {
    const f = await fixture(); const server = createControlRoomServer(f.service, f.executor);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    try {
      const address = server.address() as { port: number };
      for (const action of ["execute", "messages", "resume"]) for (const extra of [{ additionalDirectories: [f.home] }, { roots: [f.home] }, { editPolicy: "expand" }]) {
        const response = await fetch(`http://127.0.0.1:${address.port}/api/control-room/tasks/${f.task.id}/${action}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ provider: "claude", prompt: "test", ...extra }) });
        expect(response.status).toBe(400); expect(await response.json()).toMatchObject({ error: expect.stringMatching(/escopo|Política/) });
      }
      expect(f.store.listExecutions(f.task.id)).toEqual([]); expect(f.requests).toEqual([]);
    } finally { await new Promise<void>((resolve) => server.close(() => resolve())); }
  });

  it("uses a new session when a legacy Claude run has no roots record and preserves follow-up context", async () => {
    const f = await fixture();
    const running = await f.service.dispatch(f.task.id, { selectedProvider: "claude", reason: "legacy", candidates: [], requestedActions: [] });
    const prior = f.store.listExecutions(f.task.id)[0]!;
    f.service.setExecutionMetadata(prior.id, running.dispatchLease!, "acp", null, "legacy-session");
    f.service.finishProviderRun(f.task.id, running.dispatchLease!, { provider: "claude", status: "success", response: "legacy", durationMs: 1 });
    await f.executor.continueTask(f.task.id, "Continue daqui"); await f.settled();
    expect(f.requests[0]).not.toHaveProperty("sessionId"); expect(f.requests[0]?.prompt).toContain(f.prompt); expect(f.requests[0]?.prompt).toContain("Continue daqui");
  });

  it("does not re-resolve an old canonical root to authorize a session after a junction retarget", async () => {
    const f = await fixture(); await f.executor.start(f.task.id, "claude"); await f.settled();
    await rename(f.root, join(f.home, "old-project")); const target = join(f.home, "other-project"); await mkdir(target); await writeFile(join(target, "sample.ts"), "different");
    await symlink(target, f.root, "junction");
    await f.executor.continueTask(f.task.id, "Continue daqui"); await f.settled();
    expect(f.requests[1]).not.toHaveProperty("sessionId");
    expect(f.requests[1]?.prompt).toContain(f.prompt);
  });
});
