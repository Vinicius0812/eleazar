import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { ControlRoomService } from "../src/core/control-room-service.js";
import { SqliteControlRoomStore } from "../src/persistence/sqlite-control-room-store.js";

const compiled = process.env.ELEAZAR_MCP_TEST_COMPILED === "1";
const cli = compiled
  ? [resolve("dist/src/mcp/cli.js")]
  : ["--import", "tsx", resolve("src/mcp/cli.ts")];
const name = "eleazar_task_status";
/** Upper bound for a cold Node + tsx start on a loaded machine. A server that crashes closes the pipe and fails at once. */
const startupTimeoutMs = 30_000;
let root: string;
let store: SqliteControlRoomStore | undefined;
const clients: Client[] = [];

beforeEach(() => { root = mkdtempSync(join(tmpdir(), "eleazar mcp ")); });
afterEach(async () => {
  try { await Promise.all(clients.splice(0).map((client) => client.close())); }
  finally {
    store?.close();
    store = undefined;
    // Windows may hold the database for a moment after the server process ended.
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

function database() { return join(root, ".eleazar", "control-room.sqlite"); }

function fixture() {
  store = new SqliteControlRoomStore(database());
  const service = new ControlRoomService(store);
  const first = service.registerProject({ name: "private project name", path: root });
  const otherRoot = join(root, "other project");
  mkdirSync(otherRoot);
  const second = service.registerProject({ name: "other project", path: otherRoot });
  const makeTask = (projectId: string) => service.createTask({
    projectId, title: "private task title", prompt: "private task prompt"
  });
  return { service, task: service.getTask(makeTask(first.id).id)!, otherTask: service.getTask(makeTask(second.id).id)! };
}

async function connect(projectId: string, taskId: string) {
  const client = new Client({ name: "eleazar-test-client", version: "0.1.0" });
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [...cli, "--control-room-dir", root, "--project-id", projectId, "--task-id", taskId],
    ...(compiled ? { cwd: root } : {}),
    stderr: "pipe"
  });
  clients.push(client);
  // The answer to `initialize` is the server's readiness signal.
  await client.connect(transport, { timeout: startupTimeoutMs });
  return client;
}

describe("task status MCP over stdio", { timeout: startupTimeoutMs + 15_000 }, () => {
  it("lists only the read-only tool and reads the selected task live without returning private data", async () => {
    const { task, service } = fixture();
    const client = await connect(task.projectId, task.id);
    const { tools } = await client.listTools();
    expect(tools.map((tool) => tool.name)).toEqual([name]);
    expect(tools[0]?.annotations).toMatchObject({ readOnlyHint: true, destructiveHint: false });
    expect(tools[0]?.inputSchema).toMatchObject({ type: "object", additionalProperties: false });
    const first = await client.callTool({ name });
    const expected = { status: "queued", updatedAt: task.updatedAt };
    expect(first).toEqual({ structuredContent: expected, content: [{ type: "text", text: JSON.stringify(expected) }] });
    expect(store?.getTask(task.id)).toEqual(task);
    const cancelled = service.transitionTask(task.id, "cancelled", "test-operator");
    expect((await client.callTool({ name })).structuredContent).toEqual({
      status: "cancelled", updatedAt: cancelled.updatedAt
    });
    service.deleteTask(task.id);
    const afterDeletion = await client.callTool({ name, arguments: {} });
    expect(afterDeletion).toMatchObject({ isError: true });
    expect(afterDeletion).not.toHaveProperty("structuredContent");
  });

  it("rejects override arguments and offers no task execution or file access", async () => {
    const { task, otherTask } = fixture();
    const client = await connect(task.projectId, task.id);
    for (const request of [
      { name, arguments: { taskId: otherTask.id, projectId: otherTask.projectId, path: root } },
      { name: "eleazar_run_task", arguments: {} },
      { name: "eleazar_read_file", arguments: {} }
    ]) {
      const result = await client.callTool(request);
      expect(result).toMatchObject({ isError: true });
      expect(result).not.toHaveProperty("structuredContent");
    }
    expect(store?.getTask(task.id)).toEqual(task);
    expect(store?.getTask(otherTask.id)).toEqual(otherTask);
  });

  it("does not return a task registered under a different project", async () => {
    const { task, otherTask } = fixture();
    const client = await connect(task.projectId, otherTask.id);
    const result = await client.callTool({ name });
    expect(result).toEqual({
      isError: true, content: [{ type: "text", text: "A tarefa compartilhada não está disponível." }]
    });
  });

  it("does not create an absent database or disclose its location", async () => {
    const client = await connect(randomUUID(), randomUUID());
    const result = await client.callTool({ name });
    expect(result).toEqual({
      isError: true, content: [{ type: "text", text: "Não foi possível consultar a tarefa compartilhada." }]
    });
    expect(existsSync(database())).toBe(false);
    expect(existsSync(join(root, ".eleazar"))).toBe(false);
  });

  it("fails closed for missing or invalid operator scope without polluting stdout", () => {
    const result = spawnSync(process.execPath, [...cli, "--task-id", "not-an-id"], {
      encoding: "utf8", timeout: startupTimeoutMs
    });
    expect(result.status).toBe(1);
    expect(result.stdout).toBe("");
    expect(result.stderr).toContain("Uso: eleazar-mcp");
    expect(result.stderr).not.toContain("not-an-id");
  });
});
