import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { afterEach, expect, it, vi } from "vitest";

import { CodexAcpClient } from "../src/adapters/codex-acp.js";
import { agentProcesses, ProcessRegistry } from "../src/adapters/process-tree.js";
import { shutDownHost } from "../src/control-room/host-shutdown.js";
import { createLocalControlRoomService } from "../src/control-room/local-service.js";
import { ControlRoomTaskExecutor, type ControlRoomTaskRunner } from "../src/control-room/task-executor.js";
import type { RouteDecision } from "../src/core/contracts.js";
import { SqliteControlRoomStore } from "../src/persistence/sqlite-control-room-store.js";
import { acpRegistry } from "./helpers.js";

afterEach(() => { vi.useRealTimers(); });

function alive(pid: number): boolean { try { process.kill(pid, 0); return true; } catch { return false; } }

it("stops waiting at its limit, reports what is still alive and runs every final step", async () => {
  vi.useFakeTimers();
  const order: string[] = [];
  const warn = vi.fn();
  const ended = shutDownHost({
    stop: [() => new Promise(() => {}), () => { throw new Error("falhou"); }, async () => { order.push("stop"); }],
    endProcesses: async () => { order.push("processes"); return [4321]; },
    finish: [() => { order.push("store"); throw new Error("banco ocupado"); }, () => { order.push("lock"); }],
    warn
  });
  await vi.advanceTimersByTimeAsync(2_900);
  expect(order).toEqual(["stop"]);
  await vi.advanceTimersByTimeAsync(200);
  expect(await ended).toBe(1);
  expect(order).toEqual(["stop", "processes", "store", "lock"]);
  expect(warn.mock.calls.flat().join(" ")).toMatch(/4321.*banco ocupado/);
});

it("ends a tracked process and refuses new ones afterwards", async () => {
  const registry = new ProcessRegistry();
  registry.assertOpen();
  const isolated = process.platform !== "win32";
  const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 500)"], { stdio: "ignore", windowsHide: true, detached: isolated });
  registry.track(child, isolated);
  expect(registry.size).toBe(1);
  expect(await registry.close()).toEqual([]);
  expect(registry.size).toBe(0);
  expect(child.exitCode !== null || child.signalCode !== null).toBe(true);
  expect(() => registry.assertOpen()).toThrow("encerrando");
});

// Closes the registry shared by every ACP client of this test file, so it stays last.
it("ends the agent and the command it started, and records the interruption of the task", async () => {
  const directory = await mkdtemp(join(tmpdir(), "eleazar-host-shutdown-"));
  const databasePath = join(directory, ".eleazar", "control-room.sqlite");
  const store = new SqliteControlRoomStore(databasePath);
  const service = createLocalControlRoomService(store);
  const client = new CodexAcpClient({ entryPath: fileURLToPath(new URL("./fixtures/fake-acp-agent.mjs", import.meta.url)),
    resolveRuntime: async () => ({ path: process.execPath, version: "codex-cli 0.167.0", source: "override" }) });
  const route: RouteDecision = { taskKind: "implementation", selected: "codex",
    candidates: [{ provider: "codex", score: 1, reasons: ["teste"], health: { provider: "codex", available: true, authenticated: true, detail: "teste" } }] };
  const runner: ControlRoomTaskRunner = { router: { route: async () => route }, run: async (request) => ({ route, result: await client.run(request) }) };
  const executor = new ControlRoomTaskExecutor(service, runner, acpRegistry());
  let pids: number[] = [];
  try {
    const project = service.registerProject({ name: "Projeto", path: directory });
    const task = service.createTask({ projectId: project.id, title: "Longa", prompt: "TREE", kind: "implementation" });
    const waiting = service.createTask({ projectId: project.id, title: "Depois", prompt: "Fazer", kind: "implementation" });
    await executor.start(task.id, "codex");
    await vi.waitFor(() => {
      const { outcome } = JSON.parse(readFileSync(join(directory, "tree-report.json"), "utf8")) as { outcome: { agent: number; command: number } };
      pids = [outcome.agent, outcome.command];
    }, { timeout: 10_000, interval: 50 });
    expect(pids.map(alive)).toEqual([true, true]);

    const reason = "O Eleazar foi encerrado durante a execução.";
    expect(await shutDownHost({ stop: [() => executor.closeAll(reason)], endProcesses: (timeoutMs) => agentProcesses.close(timeoutMs), finish: [] })).toBe(0);
    await vi.waitFor(() => expect(pids.map(alive)).toEqual([false, false]), { timeout: 5_000 });
    expect(executor.hasActiveRuns()).toBe(false);
    await expect(executor.start(waiting.id, "codex")).rejects.toThrow("encerrando");
    expect(await client.run({ cwd: directory, prompt: "Fazer" })).toMatchObject({ status: "error", error: expect.stringContaining("encerrando") });
    store.close();

    const reopened = new SqliteControlRoomStore(databasePath);
    try {
      expect(reopened.getTask(task.id)).toMatchObject({ status: "failed", dispatchLease: null });
      expect(reopened.getTask(waiting.id)?.status).toBe("queued");
      const execution = reopened.listExecutions(task.id)[0]!;
      expect(execution).toMatchObject({ status: "failed", summary: reason });
      expect(reopened.listExecutionEvents(execution.id).at(-1)).toMatchObject({ kind: "interrupted", payload: { reason } });
      expect(reopened.listTransitions(task.id).at(-1)).toMatchObject({ toStatus: "failed", actor: "shutdown", reason });
      expect(reopened.recoverInterruptedExecutions("reinício")).toBe(0); // nothing is left for the next start
    } finally { reopened.close(); }
  } finally {
    for (const pid of pids.filter(alive)) { try { process.kill(pid, "SIGKILL"); } catch { /* already gone */ } }
    store.close();
    await rm(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
}, 30_000);
