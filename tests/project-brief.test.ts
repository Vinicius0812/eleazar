import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Server } from "node:http";
import { Readable } from "node:stream";

import { describe, expect, it, vi } from "vitest";

import { createConversationService } from "../src/control-room/conversations.js";
import { createControlRoomServer } from "../src/control-room/local-api.js";
import type { ControlRoomTaskExecutor } from "../src/control-room/task-executor.js";
import { ControlRoomService } from "../src/core/control-room-service.js";
import type { ConversationTurn } from "../src/core/conversations.js";
import { getProjectBrief, readProjectBriefContext, saveProjectBrief } from "../src/core/project-brief.js";
import { SqliteControlRoomStore } from "../src/persistence/sqlite-control-room-store.js";
import { acpRegistry } from "./helpers.js";

const draft = { objective: "  Entregar uma interface clara.  ", decisions: "Aceitamos o modo guiado.", nextSteps: "Validar no navegador.", sourceTaskIds: [] as string[], expectedRevision: null };

async function withStore(run: (store: SqliteControlRoomStore, path: string, directory: string) => void | Promise<void>) {
  const directory = await mkdtemp(join(tmpdir(), "eleazar-brief-"));
  const path = join(directory, "control-room.sqlite");
  const store = new SqliteControlRoomStore(path);
  try { await run(store, path, directory); }
  finally { store.close(); await rm(directory, { recursive: true, force: true }); }
}

// Exercise the real request handler without a listening socket (the sandbox can deny loopback).
function call(server: Server, method: string, path: string, body?: unknown) {
  return new Promise<{ status: number; json: unknown }>((resolve, reject) => {
    const req = Object.assign(Readable.from(body ? [Buffer.from(JSON.stringify(body))] : []), {
      method, url: `/api/control-room${path}`,
      headers: { host: "127.0.0.1:4317", "content-type": "application/json" }, socket: { remoteAddress: "127.0.0.1" },
    });
    let status = 0;
    const res = { setHeader() {}, writeHead(value: number) { status = value; }, end(text: string) {
      try { resolve({ status, json: JSON.parse(text) }); } catch (error) { reject(error); }
    } };
    server.emit("request", req, res);
  });
}

describe("project memory", () => {
  it("persists reviewed notes and task sources across a database reopen", async () => withStore((store, path, directory) => {
    const service = new ControlRoomService(store);
    const project = service.registerProject({ name: "Teste", path: directory });
    const task = service.createTask({ projectId: project.id, title: "Segredo da tarefa", prompt: "Conteúdo não compartilhado." });
    expect(getProjectBrief(store, project.id)).toBeNull();
    const saved = saveProjectBrief(store, project.id, { ...draft, sourceTaskIds: [task.id, task.id] });
    const reopen = new SqliteControlRoomStore(path);
    try {
      expect(getProjectBrief(reopen, project.id)).toEqual({ ...saved, objective: draft.objective.trim(), sourceTaskIds: [task.id] });
      const prompt = readProjectBriefContext(reopen, project.id, saved.revision);
      expect(JSON.parse(prompt)).toEqual({ objetivo: draft.objective.trim(), decisoesConfirmadas: draft.decisions, proximosPassos: draft.nextSteps });
      expect(prompt).not.toContain(task.id);
      expect(prompt).not.toContain(task.title);
      service.deleteTask(task.id);
      expect(getProjectBrief(reopen, project.id)).toEqual({ ...saved, sourceTaskIds: [] });
    } finally { reopen.close(); }
  }));

  it("rejects stale consent and concurrent changes, and never resolves another project's memory", async () => withStore(async (store, path, directory) => {
    const service = new ControlRoomService(store);
    const project = service.registerProject({ name: "Um", path: directory });
    const otherPath = join(directory, "other"); await mkdir(otherPath);
    const other = service.registerProject({ name: "Outro", path: otherPath });
    const otherTask = service.createTask({ projectId: other.id, title: "Outra tarefa", prompt: "Texto" });
    expect(() => saveProjectBrief(store, project.id, { ...draft, sourceTaskIds: [otherTask.id] })).toThrow(/não pertence/);
    const first = saveProjectBrief(store, project.id, draft);
    const another = new SqliteControlRoomStore(path);
    try {
      const current = saveProjectBrief(another, project.id, { ...draft, expectedRevision: first.revision, nextSteps: "Novo passo" });
      expect(() => saveProjectBrief(store, project.id, { ...draft, expectedRevision: first.revision })).toThrow(/outra janela/);
      expect(() => readProjectBriefContext(store, project.id, first.revision)).toThrow(/Revise a versão atual/);
      expect(() => readProjectBriefContext(store, other.id, current.revision)).toThrow(/Revise a versão atual/);
      expect(() => readProjectBriefContext(store, null, current.revision)).toThrow(/chat do projeto/);
    } finally { another.close(); }
  }));

  it("serves and saves the project brief through the local API route", async () => withStore(async (store, _path, directory) => {
    const service = new ControlRoomService(store);
    const project = service.registerProject({ name: "Teste", path: directory });
    const server = createControlRoomServer(service);
    const path = `/projects/${encodeURIComponent(project.id)}/brief`;
    expect(await call(server, "GET", path)).toEqual({ status: 200, json: null });
    const saved = await call(server, "POST", path, draft);
    expect(saved).toMatchObject({ status: 200, json: { projectId: project.id, objective: draft.objective.trim(), revision: expect.any(String) } });
    expect(await call(server, "GET", path)).toEqual(saved);
    expect(await call(server, "GET", "/projects/missing/brief")).toMatchObject({ status: 404 });
    expect(await call(server, "POST", path, draft)).toMatchObject({ status: 409 });
  }));

  it("sends reviewed text only with the selected message and rejects a stale revision before calling the provider", async () => withStore(async (store, _path, directory) => {
    const service = new ControlRoomService(store);
    const project = service.registerProject({ name: "Teste", path: directory });
    const saved = saveProjectBrief(store, project.id, draft);
    const turns: ConversationTurn[] = [];
    const chat = createConversationService(store, service, acpRegistry(), { async respond(turn) {
      turns.push(turn); return { text: "Resposta simulada." };
    } });
    const thread = chat.create({ projectId: project.id });
    const server = createControlRoomServer(service, undefined, undefined, undefined, undefined, undefined, undefined, undefined, chat);
    const path = `/conversations/${thread.id}/messages/context`;
    expect(await call(server, "POST", path, { text: "Primeiro pedido", mode: "chat" })).toMatchObject({ status: 202 });
    await vi.waitFor(() => expect(chat.isActive(thread.id)).toBe(false));
    expect(turns[0]?.prompt).not.toContain(draft.decisions);
    expect(await call(server, "POST", path, { text: "Usando a memória", mode: "chat", projectBriefRevision: saved.revision })).toMatchObject({ status: 202 });
    await vi.waitFor(() => expect(chat.isActive(thread.id)).toBe(false));
    expect(turns[1]?.prompt).toContain(draft.decisions);
    expect(await call(server, "POST", path, { text: "Outro pedido", mode: "chat" })).toMatchObject({ status: 202 });
    await vi.waitFor(() => expect(chat.isActive(thread.id)).toBe(false));
    expect(turns[2]?.prompt).not.toContain(draft.decisions);
    saveProjectBrief(store, project.id, { ...draft, decisions: "Uma edição posterior.", expectedRevision: saved.revision });
    expect(await call(server, "POST", path, { text: "Cópia antiga", mode: "chat", projectBriefRevision: saved.revision })).toMatchObject({ status: 409 });
    expect(turns).toHaveLength(3);
    expect(chat.get(thread.id).messages.map((message) => message.content)).not.toContain("Cópia antiga");
  }));

  it("requires review before delegating any memory-based proposal and discards proposals for another project", async () => withStore(async (store, _path, directory) => {
    const service = new ControlRoomService(store);
    const project = service.registerProject({ name: "Teste", path: directory });
    const otherPath = join(directory, "other"); await mkdir(otherPath);
    const other = service.registerProject({ name: "Outro", path: otherPath });
    service.setProjectAutoDelegate(project.id, true);
    service.setProjectAutoDelegate(other.id, true);
    const saved = saveProjectBrief(store, project.id, draft);
    const createAndStart = vi.fn();
    const executor = { createAndStart } as unknown as ControlRoomTaskExecutor;
    const chat = createConversationService(store, service, acpRegistry(), { async respond() {
      return { text: JSON.stringify({ reply: "Propostas", proposals: [project, other].map(({ id }) => ({ projectId: id, title: "Aplicar decisão", prompt: saved.decisions })) }) };
    } }, executor);
    const thread = chat.create({ projectId: project.id });
    await chat.sendInput(thread.id, "Planeje a mudança", "coordinator", { projectBriefRevision: saved.revision });
    await vi.waitFor(() => expect(chat.isActive(thread.id)).toBe(false));
    expect(chat.get(thread.id).messages.at(-1)?.proposals).toEqual([expect.objectContaining({ projectId: project.id, status: "proposed" })]);
    expect(createAndStart).not.toHaveBeenCalled();
  }));
});
