import { randomUUID } from "node:crypto";
import { access, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { expect, it } from "vitest";

import { ControlRoomService } from "../src/core/control-room-service.js";
import { createControlRoomBackup, restoreControlRoomBackup, verifyControlRoomBackup } from "../src/persistence/control-room-backup.js";
import { SqliteControlRoomStore } from "../src/persistence/sqlite-control-room-store.js";

it("backs up a live WAL database and only its referenced attachments, then restores to a new directory", async () => {
  const root = await mkdtemp(join(tmpdir(), "eleazar-backup-"));
  const database = join(root, ".eleazar", "control-room.sqlite");
  const store = new SqliteControlRoomStore(database);
  try {
    const service = new ControlRoomService(store);
    const project = service.registerProject({ name: "Projeto salvo", path: root });
    const bytes = Buffer.from("fixture de imagem");
    const task = service.createTask({ projectId: project.id, title: "Tarefa salva", prompt: "Faça um teste" },
      { provider: "claude", images: [{ mimeType: "image/png", data: bytes.toString("base64") }] });
    const now = new Date().toISOString();
    const imageId = randomUUID();
    store.createConversation({ id: "chat", title: "Conversa salva", space: "code", projectId: project.id, createdAt: now, updatedAt: now });
    store.saveConversationMessageWithImages({ id: "mensagem", conversationId: "chat", role: "user", mode: "chat", kind: "text",
      content: "Histórico salvo", proposals: [], status: "done", error: null, createdAt: now, updatedAt: now },
    [{ id: imageId, name: "imagem.png", mimeType: "image/png", size: bytes.length, bytes }]);
    await writeFile(join(root, ".eleazar", "credenciais-ficticias.json"), "não copiar");
    await writeFile(join(database + ".task-images", randomUUID()), "anexo órfão");

    const backup = await createControlRoomBackup(database, join(root, "backups"));
    expect(await verifyControlRoomBackup(backup.path)).toEqual(backup);
    expect(backup.attachments).toBe(2);
    expect((await readdir(backup.path)).sort()).toEqual(["control-room.sqlite", "control-room.sqlite.chat-images", "control-room.sqlite.task-images", "manifest.json"]);
    expect(await readdir(join(backup.path, "control-room.sqlite.task-images"))).toHaveLength(1);

    const occupied = join(root, "ocupada");
    await mkdir(occupied);
    await writeFile(join(occupied, ".env"), "fixture");
    await expect(restoreControlRoomBackup(backup.path, occupied)).rejects.toMatchObject({ code: "EEXIST" });
    expect(await readFile(join(occupied, ".env"), "utf8")).toBe("fixture");

    const target = join(root, "novo");
    await expect(restoreControlRoomBackup(backup.path, target)).resolves.toEqual({ path: target, attachments: 2 });
    const restored = new SqliteControlRoomStore(join(target, ".eleazar", "control-room.sqlite"));
    try {
      expect(restored.getProject(project.id)?.name).toBe("Projeto salvo");
      expect(restored.getConversationMessage("mensagem")?.content).toBe("Histórico salvo");
      expect(restored.getConversationImage("chat", imageId)?.bytes).toEqual(bytes);
      expect(restored.getTaskImageInput(task.id)).toEqual(store.getTaskImageInput(task.id));
    } finally { restored.close(); }

    const corruptTarget = join(root, "falha");
    await writeFile(join(backup.path, "control-room.sqlite.chat-images", imageId), "corrompido");
    await expect(restoreControlRoomBackup(backup.path, corruptTarget)).rejects.toThrow(/alterada/);
    await expect(access(corruptTarget)).rejects.toMatchObject({ code: "ENOENT" });
    expect(store.getConversationImage("chat", imageId)?.bytes).toEqual(bytes);
  } finally {
    store.close();
    await rm(root, { recursive: true, force: true, maxRetries: 3 });
  }
});
