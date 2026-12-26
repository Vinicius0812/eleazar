import { spawn, type ChildProcess } from "node:child_process";
import { EventEmitter } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

import { expect, it, vi } from "vitest";

import { createHttpControlRoomClient } from "../apps/control-room/src/services/http-client.js";
import { scrubGroupApiKeys } from "../src/adapters/group-chat-http.js";
import { resolveDevCommands } from "../src/control-room/dev-commands.js";
import { superviseProcesses } from "../src/control-room/dev-supervisor.js";
import { controlRoomRestartExitCode, HostMaintenance } from "../src/control-room/host-maintenance.js";
import { createControlRoomServer } from "../src/control-room/local-api.js";
import { ControlRoomService } from "../src/core/control-room-service.js";
import { SqliteControlRoomStore } from "../src/persistence/sqlite-control-room-store.js";

async function listen(server: Server) {
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("A API de teste não iniciou.");
  return `http://127.0.0.1:${address.port}/api/control-room`;
}

function close(server: Server) {
  return new Promise<void>((resolve) => {
    server.close(() => resolve());
    server.closeAllConnections();
  });
}

it("negotiates the actual server contract, persists requests, and guards maintenance across clients", async () => {
  const root = await mkdtemp(join(tmpdir(), "eleazar-host-contract-"));
  const store = new SqliteControlRoomStore(join(root, "state.sqlite"));
  const service = new ControlRoomService(store);
  let closed = false;
  const restart = vi.fn(() => { closed = true; });
  let active = true;
  let release = () => {};
  const copying = new Promise<void>((resolve) => { release = resolve; });
  const backup = vi.fn(async () => { await copying; return { path: root, createdAt: "2026-12-14", attachments: 0 }; });
  const host = new HostMaintenance({
    busy: () => {
      if (closed) throw new Error("O banco da fixture foi fechado.");
      return active ? ["terminais abertos"] : [];
    },
    restart,
    backup
  });
  const server = createControlRoomServer(service, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, host);
  try {
    const base = await listen(server);
    const client = createHttpControlRoomClient(base);
    const check = await client.checkHost!();
    expect(check).toMatchObject({ state: "ready", info: { protocolVersion: 1, capabilities: ["mutations", "restart", "backup"], busy: ["terminais abertos"] } });
    await expect(client.pickPath!({ mode: "file", title: "Abrir", initial: "", extensions: ["../"] })).rejects.toMatchObject({ status: 400 });
    const preflight = await fetch(`${base}/host/backup`, { method: "OPTIONS", headers: { origin: "http://127.0.0.1:5173", "access-control-request-method": "POST", "access-control-request-headers": "content-type, x-eleazar-instance, x-eleazar-protocol" } });
    expect(preflight.headers.get("access-control-allow-origin")).toBe("http://127.0.0.1:5173");
    expect(preflight.headers.get("access-control-allow-headers")).toContain("x-eleazar-instance");
    const project = await client.registerProject({ name: "Contrato", directories: [{ path: root }] });
    const directoryId = project.directories[0]!.id;
    const task = await client.createTask({ projectId: project.id, targetDirectoryId: directoryId, directoryIds: [directoryId], title: "Salva", prompt: "Teste", priority: "normal" });
    expect((await client.getSnapshot()).tasks).toMatchObject([{ id: task.id, title: "Salva", status: "queued" }]);
    await expect(client.restartHost!()).rejects.toThrow(/terminais abertos/);
    await expect(client.backupHost!()).rejects.toThrow(/terminais abertos/);
    expect(restart).not.toHaveBeenCalled();
    expect(backup).not.toHaveBeenCalled();

    active = false;
    const inProgress = client.backupHost!().then((result) => ({ result }), (error: unknown) => ({ error }));
    await vi.waitFor(() => expect(backup).toHaveBeenCalledOnce());
    await expect(client.restartHost!()).rejects.toThrow(/backup em andamento/);
    await expect(client.registerProject({ name: "Bloqueado", directories: [{ path: root }] })).rejects.toThrow(/manutenção/);
    release();
    expect(await inProgress).toEqual({ result: { path: root, createdAt: "2026-12-14", attachments: 0 } });
    await expect(client.restartHost!()).resolves.toBeUndefined();
    expect(restart).toHaveBeenCalledOnce();
    await expect(client.checkHost!()).resolves.toMatchObject({ state: "ready", info: { busy: ["reinício em andamento"] } });
  } finally {
    release();
    await close(server);
    store.close();
    await rm(root, { recursive: true, force: true, maxRetries: 3 });
  }
});

it("treats a 404 as a legacy host and blocks operations for an incompatible protocol", async () => {
  let legacy = true;
  let writes = 0;
  const server = createServer((request, response) => {
    if (request.method === "POST") writes++;
    response.writeHead(legacy ? 404 : 200, { "content-type": "application/json" });
    response.end(JSON.stringify(legacy ? {} : { protocolVersion: 999 }));
  });
  try {
    const client = createHttpControlRoomClient(await listen(server));
    await expect(client.checkHost!()).resolves.toEqual({ state: "legacy" });
    await expect(client.retryTask("t")).rejects.toThrow(/diagnóstico/);
    legacy = false;
    await expect(client.checkHost!()).resolves.toEqual({ state: "incompatible", serverVersion: 999 });
    await expect(client.retryTask("t")).rejects.toThrow(/diagnóstico/);
    expect(writes).toBe(0);
  } finally { await close(server); }
});

it("restarts the real managed TSX host after terminals close and keeps the companion process running", async () => {
  const home = await mkdtemp(join(tmpdir(), "eleazar-managed-host-"));
  const reservation = createServer();
  const base = await listen(reservation);
  await close(reservation);
  const root = resolve(import.meta.dirname, "..");
  const [api] = resolveDevCommands(root);
  const env = { ...api!.env, ELEAZAR_CONTROL_ROOM_PORT: new URL(base).port, ELEAZAR_CONTROL_ROOM_DATA_DIR: join(home, ".eleazar"),
    ELEAZAR_CONTROL_ROOM_PR_POLL_SECONDS: "0", ELEAZAR_CONTROL_ROOM_BACKUP_HOURS: "0", ELEAZAR_GROUP_CHAT_LIVE: "0", ELEAZAR_GROUP_CHAT_DEMO: "0" };
  scrubGroupApiKeys(env);
  const signals = new EventEmitter();
  const children: ChildProcess[] = [];
  const done = superviseProcesses({
    commands: [
      { ...api!, args: [api!.args[0]!, resolve(root, "src/control-room/serve.ts")], cwd: home, env },
      { name: "Interface de teste", command: process.execPath, args: ["-e", "setInterval(() => {}, 500)"], cwd: home }
    ],
    signals, stdio: "ignore", log: () => {},
    spawnProcess(command, args, options) {
      const child = spawn(command, args, options);
      children.push(child);
      return child;
    }
  });
  try {
    const client = createHttpControlRoomClient(base);
    const before = await vi.waitFor(async () => {
      const host = await client.checkHost!();
      if (host.state !== "ready") throw new Error("O servidor TSX de teste ainda não está pronto.");
      return host.info;
    }, { timeout: 10_000, interval: 250 });
    const project = await client.registerProject({ name: "Persistido", directories: [{ path: home }] });
    const terminal = await client.openTerminal(project.id, project.directories[0]!.id);
    await expect(client.restartHost!()).rejects.toThrow(/terminais abertos/);
    expect(children).toHaveLength(2);
    await client.closeTerminal(terminal.id);
    await client.restartHost!();
    await vi.waitFor(async () => {
      const host = await client.checkHost!();
      expect(host).toMatchObject({ state: "ready" });
      expect(host.state === "ready" && host.info.instanceId).not.toBe(before.instanceId);
      expect(children).toHaveLength(3);
    }, { timeout: 10_000, interval: 250 });
    expect(children[0]?.exitCode).toBe(controlRoomRestartExitCode);
    expect(children[1]).toMatchObject({ exitCode: null, signalCode: null });
    expect((await client.getSnapshot()).projects).toMatchObject([{ id: project.id, name: "Persistido" }]);

    // Work in progress is ended by the host itself: a forced end would leave exit code 1 on Windows, a signal elsewhere.
    await client.openTerminal(project.id, project.directories[0]!.id);
    signals.emit("SIGINT");
    expect(await done).toBe(0);
    expect(children[2]).toMatchObject({ exitCode: 0, signalCode: null });
  } finally {
    signals.emit("SIGINT");
    await done;
    await rm(home, { recursive: true, force: true, maxRetries: 5 });
  }
}, 35_000);
