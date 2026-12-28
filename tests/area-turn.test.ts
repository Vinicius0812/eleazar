import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import { prepareAreaTurn } from "../src/control-room/area-turn.js";
import { createLocalControlRoomService } from "../src/control-room/local-service.js";
import { ProjectAreas } from "../src/control-room/project-areas.js";
import type { AgentAdapter, AgentRunRequest, AgentUpdate } from "../src/core/contracts.js";
import type { ControlRoomTask } from "../src/core/control-room.js";
import { SqliteControlRoomStore } from "../src/persistence/sqlite-control-room-store.js";
import { registryOf } from "./helpers.js";

const adapter = (provider: string): AgentAdapter => ({ provider, supportedTasks: new Set(["implementation"]), run: vi.fn<AgentAdapter["run"]>(),
  health: async () => ({ provider, available: true, authenticated: true, detail: "falso" }) });
const registry = registryOf([adapter("claude"), adapter("codex")]);

let temp: string;
let db: SqliteControlRoomStore;
let service: ReturnType<typeof createLocalControlRoomService>;
let task: ControlRoomTask;
let areaId: string;
let updates: AgentUpdate[];

beforeEach(async () => {
  temp = await mkdtemp(join(await realpath(tmpdir()), "eleazar-turno-area-"));
  await mkdir(join(temp, "project", "area"), { recursive: true });
  await writeFile(join(temp, "project", "area", "one.txt"), "sintético");
  db = new SqliteControlRoomStore(join(temp, "control-room.sqlite"));
  service = createLocalControlRoomService(db);
  const project = service.registerProject({ name: "Projeto", path: join(temp, "project") });
  areaId = new ProjectAreas(service).create(project.id, project.directories[0]!.id, "area", "Área").id;
  task = service.createTask({ projectId: project.id, areaId, title: "Área", prompt: "Editar", kind: "implementation" });
  updates = [];
  vi.spyOn(service, "recordAgentUpdate").mockImplementation((_execution, _lease, update) => { updates.push(update); });
});
afterEach(async () => {
  vi.restoreAllMocks();
  db.close();
  await rm(temp, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

const prepare = (provider = "claude", extra: Partial<AgentRunRequest> = {}) => prepareAreaTurn({ service, task, areaId, executionId: "atual",
  descriptor: registry.get(provider)?.descriptor, context: "Contexto aprovado",
  request: { cwd: join(temp, "project"), prompt: "substituído", editPolicy: "scope", additionalDirectories: [temp], ...extra } });

it("limita o pedido à pasta da Área e registra o escopo antes da política", async () => {
  const { path } = new ProjectAreas(service).executionScope(task.projectId, areaId);
  const turn = await prepare();
  expect(turn.path).toBe("area");
  expect(turn.request).toMatchObject({ cwd: path, editPolicy: "scope", additionalDirectories: [] });
  expect(turn.request.prompt).toContain("one.txt");
  expect(turn.request.prompt).toContain("Contexto aprovado");
  expect(turn.request.prompt).not.toContain("substituído");
  expect(updates).toMatchObject([
    { sessionId: "", kind: "area_scope", payload: { areaId, guarantee: "cooperative", osSandbox: false, itemsChecked: 1 } },
    { sessionId: "", kind: "edit_policy", payload: { mode: "scope", roots: [path], scopeExpansion: false } }
  ]);
  expect(() => turn.request.assertAreaScope?.()).not.toThrow();
});

it("recusa um provedor sem a garantia de Área antes de registrar o escopo", async () => {
  await expect(prepare("codex")).rejects.toMatchObject({ statusCode: 409 });
  expect(updates).toEqual([]);
});

it("recusa uma pasta diferente da usada nos turnos anteriores", async () => {
  vi.spyOn(service.store, "listExecutions").mockReturnValue([{ id: "anterior" }] as never);
  vi.spyOn(service.store, "listExecutionEvents").mockReturnValue([{ kind: "area_scope", payload: { identity: "outra" } }] as never);
  await expect(prepare()).rejects.toThrow("A pasta de execução da Área mudou.");
  expect(updates).toEqual([]);
});

it("confere a política de novo depois da preparação", async () => {
  let changed = false;
  const turn = await prepare("claude", { assertCurrentPolicy: () => { if (changed) throw new Error("A política mudou."); } });
  changed = true;
  expect(() => turn.assertScope()).toThrow("A política mudou.");
  expect(() => turn.request.assertAreaScope?.()).toThrow("A política mudou.");
});
