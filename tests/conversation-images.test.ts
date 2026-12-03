import { randomUUID } from "node:crypto";
import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import type { Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import Database from "better-sqlite3";
import { expect, it, vi } from "vitest";
import { createControlRoomServer } from "../src/control-room/local-api.js";
import { ControlRoomService } from "../src/core/control-room-service.js";
import { ConversationService } from "../src/core/conversation-service.js";
import { redirectMarker, type ConversationTurn } from "../src/core/conversations.js";
import { SqliteControlRoomStore } from "../src/persistence/sqlite-control-room-store.js";

const data = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jZWQAAAAASUVORK5CYII=";
const upload = { name: "../print.png", mimeType: "image/png", data };

function call(server: Server, method: string, path: string, input?: unknown) {
  return new Promise<{ status: number; body: string | Buffer; headers: Record<string, string> }>((resolve) => {
    const req = Object.assign(Readable.from(input ? [Buffer.from(JSON.stringify(input))] : []), {
      method, url: `/api/control-room/conversations${path}`,
      headers: { host: "127.0.0.1:4317", origin: "http://127.0.0.1:5173", "content-type": "application/json" },
      socket: { remoteAddress: "127.0.0.1" }
    });
    let status = 0;
    const headers: Record<string, string> = {};
    const res = {
      setHeader(key: string, value: string) { headers[key] = value; },
      writeHead(value: number, fields: Record<string, string>) { status = value; Object.assign(headers, fields); },
      end(body: string | Buffer) { resolve({ status, body, headers }); }
    };
    server.emit("request", req, res);
  });
}

it("migrates an old chat, keeps image bytes private, and carries only explicit images through coordinator review", async () => {
  const temp = await mkdtemp(join(tmpdir(), "eleazar-chat-images-"));
  const path = join(temp, "control-room.sqlite");
  const original = new Database(path);
  original.exec(`CREATE TABLE conversations (id TEXT PRIMARY KEY, title TEXT NOT NULL, project_id TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
    CREATE TABLE conversation_messages (id TEXT PRIMARY KEY, conversation_id TEXT NOT NULL, role TEXT NOT NULL, mode TEXT NOT NULL, kind TEXT NOT NULL, content TEXT NOT NULL,
      proposals_json TEXT NOT NULL, status TEXT NOT NULL, error TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
    INSERT INTO conversations VALUES ('old', 'Histórico', NULL, '2026-01-01', '2026-01-01');
    INSERT INTO conversation_messages VALUES ('m0','old','user','chat','text','Mensagem antiga','[]','done',NULL,'2026-01-01','2026-01-01');`);
  original.close();
  const db = new SqliteControlRoomStore(path);
  try {
    expect(db.getConversationMessage("m0")).toMatchObject({ content: "Mensagem antiga" });
    const service = new ControlRoomService(db);
    const project = service.registerProject({ name: "Demo", path: temp });
    const respond = vi.fn(async (turn: ConversationTurn) => ({ text: turn.mode === "chat" ? `Requer uma tarefa. ${redirectMarker}` : JSON.stringify({
      reply: "Proposta", proposals: [{ projectId: project.id, title: "Ajustar tela", prompt: "Ajuste o visual" }]
    }) }));
    const delegate = vi.fn(async () => []);
    const conversations = new ConversationService(db, { respond }, {
      catalog: () => ({ projects: [project], agents: [] }), workspace: () => null, autoDelegate: delegate
    });
    const server = createControlRoomServer(service, undefined, undefined, undefined, undefined, undefined, undefined, undefined, conversations);
    const id = conversations.create({ projectId: project.id }).id;
    const post = await call(server, "POST", `/${id}/messages/context`, { mode: "chat", text: "Ajuste", images: [upload] });
    expect(post.status).toBe(202);
    expect(post.body.toString()).not.toContain(data);
    await vi.waitFor(() => expect(conversations.isActive(id)).toBe(false));
    const [message, answer] = conversations.get(id).messages;
    const [image] = message!.attachments!;
    expect(image).toMatchObject({ name: "print.png", mimeType: "image/png" });
    expect(respond.mock.calls[0]![0].images).toEqual([{ mimeType: "image/png", data }]);
    const imagesDir = join(temp, "control-room.sqlite.chat-images");
    expect(await readFile(join(imagesDir, image!.id))).toEqual(Buffer.from(data, "base64"));
    const fetched = await call(server, "GET", `/${id}/images/${image!.id}`);
    expect(fetched).toMatchObject({ status: 200, body: Buffer.from(data, "base64"), headers: { "content-type": "image/png", "cache-control": "no-store" } });
    expect((await call(server, "GET", `/old/images/${image!.id}`)).status).toBe(404);
    expect((await call(server, "POST", `/${id}/messages/${answer!.id}/redirect`, {})).status).toBe(202);
    await vi.waitFor(() => expect(conversations.isActive(id)).toBe(false));
    const proposal = conversations.get(id).messages.at(-1)!.proposals[0]!;
    expect(proposal.attachments).toEqual([image]);
    expect(delegate).not.toHaveBeenCalled();
    expect(conversations.proposalImages(id, proposal, [])).toEqual([]);
    expect(conversations.proposalImages(id, proposal, [image!.id])).toEqual([{ mimeType: "image/png", data }]);
    expect(() => conversations.proposalImages(id, proposal, [randomUUID()])).toThrow(/disponíveis nesta proposta/u);
    expect(respond.mock.calls[1]![0].images).toEqual([{ mimeType: "image/png", data }]);
    expect(respond.mock.calls[1]![0].prompt).not.toContain("Requer uma tarefa.");
    expect((await call(server, "POST", `/${id}/messages/context`, { images: [{ ...upload, mimeType: "image/jpeg" }] })).status).toBe(400);
    const orphan = randomUUID();
    await writeFile(join(imagesDir, orphan), Buffer.from(data, "base64"));
    const reopened = new SqliteControlRoomStore(path);
    try {
      expect(reopened.getConversationImage(id, image!.id)?.bytes.toString("base64")).toBe(data);
      expect(await readdir(imagesDir)).toEqual([image!.id]);
    } finally { reopened.close(); }
    conversations.delete(id);
    expect(await readdir(imagesDir)).toEqual([]);
  } finally { db.close(); await rm(temp, { recursive: true, force: true }); }
});
