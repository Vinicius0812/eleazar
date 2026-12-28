import { mkdir, mkdtemp, rm } from "node:fs/promises";
import type { Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, expect, it } from "vitest";

import { errorReply } from "../src/control-room/http.js";
import { createControlRoomApi, createControlRoomServer } from "../src/control-room/local-api.js";
import { ControlRoomService } from "../src/core/control-room-service.js";
import type { LocalProject } from "../src/core/control-room.js";
import { SqliteControlRoomStore } from "../src/persistence/sqlite-control-room-store.js";

let home: string;
let store: SqliteControlRoomStore;
let service: ControlRoomService;
let project: LocalProject;
const servers: Server[] = [];

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), "eleazar-routes-"));
  for (const name of ["um", "dois"]) await mkdir(join(home, name));
  store = new SqliteControlRoomStore(join(home, "state.sqlite"));
  service = new ControlRoomService(store);
  project = service.registerProject({ name: "Loja", path: join(home, "um") });
});
afterEach(async () => {
  for (const server of servers.splice(0)) await new Promise<void>((resolve) => { server.close(() => resolve()); server.closeAllConnections(); });
  store.close();
  await rm(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

async function listen(server: Server): Promise<string> {
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return `http://127.0.0.1:${(server.address() as { port: number }).port}/api/control-room`;
}
async function call(base: string, path: string, body?: unknown): Promise<{ status: number; body: unknown }> {
  const response = await fetch(base + path, body === undefined ? {} : { method: "POST", headers: { "content-type": "application/json" }, body: typeof body === "string" ? body : JSON.stringify(body) });
  return { status: response.status, body: await response.json() };
}

it("answers the same through the named and the positional entry, in every domain", async () => {
  const named = await listen(createControlRoomApi({ service }));
  const positional = await listen(createControlRoomServer(service));
  const task = service.createTask({ projectId: project.id, title: "Tela", prompt: "Implemente" });
  const requests: Array<[path: string, status: number, body?: unknown]> = [
    ["/snapshot", 200], ["/projects", 200], [`/projects/${project.id}/areas`, 200], [`/projects/${project.id}/areas-status`, 200], [`/projects/${project.id}/memories`, 200],
    [`/projects/${project.id}/files/roots`, 200], [`/projects/${project.id}/brief`, 200], [`/projects/${project.id}/icon`, 404], ["/tasks", 200], [`/tasks/${task.id}/files/roots`, 200],
    ["/templates", 200], ["/skills", 200], ["/agents", 200], ["/executions", 200], ["/executions/ausente", 404], ["/providers/status", 200], ["/autonomy", 200],
    ["/purpose-defaults", 200], ["/usage-history", 200], ["/routing/settings", 200], ["/comparisons/ausente", 200],
    // Services this host did not configure, and addresses no domain owns.
    ["/execution-limits", 400], ["/coordinations", 404], ["/conversations", 404], [`/projects/${project.id}/terminals`, 400], [`/tasks/${task.id}/actions`, 400],
    ["/pull-requests/refresh", 400, {}], ["/comparisons", 400, {}], ["/inexistente", 404], ["/inexistente", 404, {}], [`/projects/${project.id}/update`, 404],
    // An Area is only accepted where the route confines the request to it.
    ["/templates?areaId=x", 400]
  ];
  for (const [path, status, body] of requests) {
    const answer = await call(named, path, body);
    expect(answer.status, `${path}: ${JSON.stringify(answer.body)}`).toBe(status);
    const same = await call(positional, path, body);
    expect(same.status, path).toBe(status);
    if (status !== 200) expect(same.body, path).toEqual(answer.body);
  }
});

it("refuses a body over the limit with 413 and keeps serving", async () => {
  const base = await listen(createControlRoomApi({ service }));
  const over = await call(base, "/projects", JSON.stringify({ name: "x".repeat(1_000_000) }));
  expect(over).toEqual({ status: 413, body: { error: "Corpo da requisicao excede 1 MB." } });
  // Much larger than the socket buffers: the answer must arrive instead of a connection reset.
  expect((await call(base, "/projects", JSON.stringify({ name: "x".repeat(12_000_000) }))).status).toBe(413);
  expect(await call(base, "/executions/e/feedback", JSON.stringify({ rating: "x".repeat(2_000) }))).toEqual({ status: 413, body: { error: "Corpo da requisicao excede 1 KB." } });
  expect((await call(base, "/projects")).status).toBe(200);
  expect(await call(base, "/projects", "{")).toEqual({ status: 400, body: { error: "Corpo JSON invalido." } });
  expect(store.listProjects()).toHaveLength(1);
});

it("explains a main folder that already belongs to another project", async () => {
  const base = await listen(createControlRoomApi({ service }));
  const duplicated = await call(base, "/projects", { name: "Outra", path: join(home, "um") });
  expect(duplicated).toEqual({ status: 409, body: { error: expect.stringContaining("principal do projeto Loja") } });
  const other = service.registerProject({ name: "Outra", directories: [{ path: join(home, "dois") }, { path: join(home, "um") }] });
  const [second, shared] = other.directories;
  expect((await call(base, `/projects/${other.id}/update`, { name: "Outra", directories: [{ id: shared!.id }, { id: second!.id }] })).status).toBe(409);
  // Saving a project without changing its main folder never conflicts with itself.
  expect((await call(base, `/projects/${other.id}/update`, { name: "Renomeada", directories: [{ id: second!.id }, { id: shared!.id }] })).status).toBe(200);
});

it("reports a database constraint as a conflict, without its SQL", () => {
  const error = Object.assign(new Error("UNIQUE constraint failed: projects.path"), { code: "SQLITE_CONSTRAINT_UNIQUE" });
  expect(errorReply(error)).toEqual({ status: 409, message: expect.not.stringContaining("UNIQUE") });
  expect(errorReply(new Error("Campo obrigatorio: name"))).toEqual({ status: 400, message: "Campo obrigatorio: name" });
});
