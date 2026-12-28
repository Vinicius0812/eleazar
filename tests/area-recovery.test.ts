import { mkdir, mkdtemp, realpath, rename, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, expect, it, vi } from "vitest";

import { AcpConversationAgent } from "../src/adapters/acp-conversation-agent.js";
import { createConversationService } from "../src/control-room/conversations.js";
import { createControlRoomServer } from "../src/control-room/local-api.js";
import { createLocalControlRoomService } from "../src/control-room/local-service.js";
import { ProjectAreas } from "../src/control-room/project-areas.js";
import type { AgentRunResult } from "../src/core/contracts.js";
import type { LocalProject } from "../src/core/control-room.js";
import { SqliteControlRoomStore } from "../src/persistence/sqlite-control-room-store.js";
import { acpRegistry, descriptorOf } from "./helpers.js";

let temp: string;
let root: string;
let db: SqliteControlRoomStore;
let service: ReturnType<typeof createLocalControlRoomService>;
let areas: ProjectAreas;
let project: LocalProject;
let directoryId: string;

beforeEach(async () => {
  temp = await mkdtemp(join(await realpath(tmpdir()), "eleazar-area-recovery-"));
  root = join(temp, "project");
  for (const name of ["a", "b", "c"]) await mkdir(join(root, name), { recursive: true });
  await mkdir(join(temp, "extra", "web"), { recursive: true });
  db = new SqliteControlRoomStore(join(temp, "control-room.sqlite"));
  service = createLocalControlRoomService(db);
  areas = new ProjectAreas(service);
  project = service.registerProject({ name: "Projeto", directories: [{ path: root }, { path: join(temp, "extra") }] });
  directoryId = project.directories[0]!.id;
});
afterEach(async () => {
  db.close();
  await rm(temp, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

const states = () => Object.fromEntries(areas.overview(project.id).map((area) => [area.name, area.state]));
/** The folder keeps its name and becomes another one, as after a new clone. */
async function replace(name: string): Promise<void> {
  await rename(join(root, name), join(root, `old-${name}`));
  await mkdir(join(root, name, "nested"), { recursive: true });
}

it("keeps a registered folder while an active Area uses it, and frees it once the Area is archived", () => {
  const extra = project.directories[1]!;
  const web = areas.create(project.id, extra.id, "web", "Web");
  const remove = () => service.updateProject(project.id, { name: project.name, directories: [{ id: directoryId }] });
  expect(remove).toThrow(/contem Areas deste projeto \(Web\)/);
  expect(service.getProject(project.id)?.directories).toHaveLength(2);
  expect(areas.archive(project.id, web.id).state).toBe("archived");
  expect(remove().directories).toHaveLength(1);
  expect(states()).toEqual({ Web: "archived" });
  // Its folder left the project, so the operator may choose another registered one.
  expect(areas.relink(project.id, web.id, { directoryId, path: "a" })).toMatchObject({ id: web.id, directoryId, path: "a", state: "active" });
});

it("lets the other Areas work while one is invalid, still refusing overlaps with it", async () => {
  const a = areas.create(project.id, directoryId, "a", "A");
  await replace("a");
  expect(states()).toEqual({ A: "unavailable" });
  expect(areas.create(project.id, directoryId, "c", "C").path).toBe("c");
  expect(() => areas.create(project.id, directoryId, "a/nested", "Dentro")).toThrow("não podem se sobrepor");
  expect(() => areas.require(project.id, a.id)).toThrow("mudou");
});

it("links an Area again only after a decision, to a free folder of the same directory, keeping its history", async () => {
  const a = areas.create(project.id, directoryId, "a", "A");
  areas.create(project.id, directoryId, "b", "B");
  const task = service.createTask({ projectId: project.id, areaId: a.id, title: "Histórico", prompt: "Pedido" });
  expect(() => areas.relink(project.id, a.id)).toThrow("já está disponível");
  await replace("a");
  expect(() => areas.relink(project.id, a.id, { path: "b" })).toThrow("não podem se sobrepor");
  expect(() => areas.relink(project.id, a.id, { directoryId: project.directories[1]!.id, path: "web" })).toThrow("mesmo diretório");
  expect(states()).toEqual({ A: "unavailable", B: "active" });
  expect(areas.relink(project.id, a.id)).toMatchObject({ id: a.id, path: "a", state: "active" });
  expect(areas.require(project.id, a.id).id).toBe(a.id);
  await rm(join(root, "a"), { recursive: true });
  expect(areas.relink(project.id, a.id, { path: "c" })).toMatchObject({ path: "c", state: "active" });
  expect(service.listTasks(project.id)).toEqual([expect.objectContaining({ id: task.id, areaId: a.id })]);
});

it("recovers an Area that an earlier version left without its registered folder", () => {
  db.createArea({ id: "legacy", projectId: project.id, directoryId: "removed", name: "Legada", path: "x", rootIdentity: `${join(temp, "gone")}\0legacy` });
  expect(states()).toEqual({ Legada: "unavailable" });
  areas.create(project.id, directoryId, "b", "B");
  expect(() => areas.relink(project.id, "legacy")).toThrow("Pasta cadastrada não encontrada");
  expect(areas.relink(project.id, "legacy", { directoryId, path: "a" }).state).toBe("active");
});

it("does not change an Area while a task works in it", async () => {
  const a = areas.create(project.id, directoryId, "a", "A");
  const task = service.createTask({ projectId: project.id, areaId: a.id, title: "Ativa", prompt: "Pedido" });
  await service.dispatch(task.id, { selectedProvider: "claude", descriptor: descriptorOf("claude"), reason: "teste", candidates: [], requestedActions: ["read_project"] });
  expect(() => areas.archive(project.id, a.id)).toThrow("tarefa em andamento");
  expect(states()).toEqual({ A: "active" });
});

it("archives and links an Area over HTTP, except during one of its conversations", async () => {
  let answer!: (result: AgentRunResult) => void;
  const run = vi.fn(() => new Promise<AgentRunResult>((resolve) => { answer = resolve; }));
  const conversations = createConversationService(db, service, acpRegistry(), new AcpConversationAgent(() => ({ run })));
  const server = createControlRoomServer(service, undefined, undefined, undefined, undefined, undefined, undefined, undefined, conversations);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const base = `http://127.0.0.1:${(server.address() as { port: number }).port}/api/control-room/projects/${project.id}`;
  const post = (path: string, body: object = {}) => fetch(base + path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  const read = async (path: string) => (await fetch(base + path)).json();
  try {
    const a = areas.create(project.id, directoryId, "a", "A");
    const conversation = conversations.create({ projectId: project.id, areaId: a.id });
    await conversations.sendInput(conversation.id, "Explique", "chat", {});
    await vi.waitFor(() => expect(run).toHaveBeenCalledOnce());
    expect((await post(`/areas/${a.id}/archive`)).status).toBe(409);
    answer({ provider: "claude", status: "success", response: "Pronto", durationMs: 1 });
    await vi.waitFor(() => expect(conversations.isActive(conversation.id)).toBe(false));

    expect((await post(`/areas/${a.id}/archive`, { path: "a" })).status).toBe(400);
    expect((await post(`/areas/${a.id}/archive`)).status).toBe(200);
    expect(await read("/areas")).toEqual([]);
    expect(await read("/areas-status")).toMatchObject([{ id: a.id, state: "archived" }]);
    expect(conversations.get(conversation.id).messages).toHaveLength(2);
    await expect(conversations.sendInput(conversation.id, "Continue", "chat", {})).rejects.toThrow("arquivada");
    expect((await post(`/areas/${a.id}/relink`)).status).toBe(200);
    expect(await read("/areas")).toMatchObject([{ id: a.id, path: "a" }]);
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});
