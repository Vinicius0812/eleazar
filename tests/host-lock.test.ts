import { spawn } from "node:child_process";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { createServer, type Server } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

import Database from "better-sqlite3";
import { afterEach, beforeEach, expect, it } from "vitest";

import { scrubGroupApiKeys } from "../src/adapters/group-chat-http.js";
import { resolveDevCommands } from "../src/control-room/dev-commands.js";
import { acquireHostLock } from "../src/control-room/host-lock.js";
import { createLocalControlRoomService } from "../src/control-room/local-service.js";
import { SqliteControlRoomStore } from "../src/persistence/sqlite-control-room-store.js";

let home: string;
let data: string;
beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), "eleazar-host-lock-"));
  data = join(home, ".eleazar");
});
afterEach(async () => { await rm(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); });

function listen(port = 0): Promise<{ server: Server; port: number }> {
  return new Promise((done, reject) => {
    const server = createServer((socket) => socket.destroy());
    server.once("error", reject);
    server.listen(port, "127.0.0.1", () => done({ server, port: (server.address() as { port: number }).port }));
  });
}
const close = (server: Server) => new Promise<void>((done) => { server.close(() => done()); });

/** Leaves on disk the state of a host that is running a task right now. */
async function runningTask(): Promise<void> {
  const folder = join(home, "project");
  await mkdir(folder);
  const store = new SqliteControlRoomStore(join(data, "control-room.sqlite"));
  try {
    const service = createLocalControlRoomService(store);
    const project = service.registerProject({ name: "Em uso", path: folder });
    const task = service.createTask({ projectId: project.id, title: "Em execução", prompt: "Trabalhe" });
    const running = await service.dispatch(task.id, { selectedProvider: "claude", reason: "teste", candidates: [], requestedActions: ["read_project"] });
    expect(running.status).toBe("running");
  } finally { store.close(); }
}

function records(): Record<string, unknown[]> {
  const db = new Database(join(data, "control-room.sqlite"), { readonly: true });
  try {
    const tables = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name").all() as Array<{ name: string }>;
    return Object.fromEntries(tables.map(({ name }) => [name, db.prepare(`SELECT * FROM "${name}"`).all()]));
  } finally { db.close(); }
}

/** Starts the real host entry point and waits for it to end by itself. */
function startHost(port: number): Promise<{ code: number | null; output: string }> {
  const root = resolve(import.meta.dirname, "..");
  const api = resolveDevCommands(root)[0]!;
  const env = { ...api.env, ELEAZAR_CONTROL_ROOM_PORT: String(port), ELEAZAR_CONTROL_ROOM_DATA_DIR: data,
    ELEAZAR_CONTROL_ROOM_PR_POLL_SECONDS: "0", ELEAZAR_CONTROL_ROOM_BACKUP_HOURS: "0", ELEAZAR_GROUP_CHAT_LIVE: "0", ELEAZAR_GROUP_CHAT_DEMO: "0" };
  scrubGroupApiKeys(env);
  return new Promise((done, reject) => {
    const child = spawn(api.command, [api.args[0]!, resolve(root, "src/control-room/serve.ts")], { cwd: home, env, stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
    let output = "";
    child.stdout.on("data", (chunk) => { output += String(chunk); });
    child.stderr.on("data", (chunk) => { output += String(chunk); });
    // A host that wrongly starts would stay up: end it, so the assertion on the code reports the failure.
    const limit = setTimeout(() => child.kill(), 20_000);
    child.once("error", reject);
    child.once("close", (code) => { clearTimeout(limit); done({ code, output }); });
  });
}

it("gives one owner to a data directory and frees it on release", () => {
  const first = acquireHostLock(data);
  expect(() => acquireHostLock(data, 50)).toThrow("Outro Eleazar já está usando os dados");
  acquireHostLock(join(home, "other"), 50).release();
  first.release();
  first.release();
  acquireHostLock(data, 50).release();
});

it("refuses a second host with the same data before it recovers or migrates anything", async () => {
  await runningTask();
  const before = records();
  const { server, port } = await listen();
  await close(server);
  const owner = acquireHostLock(data);
  try {
    const { code, output } = await startHost(port);
    expect(code).toBe(1);
    expect(output).toContain("Outro Eleazar já está usando os dados");
    expect(records()).toEqual(before);
  } finally { owner.release(); }
}, 30_000);

it("refuses a database of a newer version with a readable message, and leaves the data free", async () => {
  await runningTask();
  const database = new Database(join(data, "control-room.sqlite"));
  try { database.pragma("user_version = 99"); } finally { database.close(); }
  const before = records();
  const { server, port } = await listen();
  await close(server);
  const { code, output } = await startHost(port);
  expect(code).toBe(1);
  expect(output).toContain("versão mais nova do Eleazar");
  expect(output).not.toContain("NewerDatabaseError");
  expect(records()).toEqual(before);
  acquireHostLock(data).release();
}, 30_000);

it("refuses an occupied port without touching the running task, and leaves the data free", async () => {
  await runningTask();
  const before = records();
  const { server, port } = await listen();
  try {
    const { code, output } = await startHost(port);
    expect(code).toBe(1);
    expect(output).toContain(`A porta ${port} já está em uso`);
    expect(records()).toEqual(before);
    acquireHostLock(data).release();
  } finally { await close(server); }
}, 30_000);
