import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { resolveChatReferences, resolveProposalChatReferences } from "../src/control-room/chat-references.js";
import { TaskFileExplorer } from "../src/control-room/file-explorer.js";
import { createLocalControlRoomService } from "../src/control-room/local-service.js";
import { ControlRoomTaskExecutor, type ControlRoomTaskRunner } from "../src/control-room/task-executor.js";
import type { RouteDecision, RouteRequest } from "../src/core/contracts.js";
import { ConversationService } from "../src/core/conversation-service.js";
import { redirectMarker, type ConversationTurn } from "../src/core/conversations.js";
import type { AgentProfile, LocalProject, Skill } from "../src/core/control-room.js";
import type { ControlRoomService } from "../src/core/control-room-service.js";
import { SkillCatalog } from "../src/core/skill-catalog.js";
import { SqliteControlRoomStore } from "../src/persistence/sqlite-control-room-store.js";
import { acpRegistry } from "./helpers.js";

const now = "2026-01-01T00:00:00.000Z";
const catalog = {
  listSkills: (): Skill[] => [
    { id: "skill-1", name: "Revisão", description: "", content: "Primeiro confira os testes.", source: "eleazar", slug: "revisao", sourcePath: "/não-enviar", supportFiles: ["/não-enviar"], importedHash: null, createdAt: now, updatedAt: now },
  ],
  listAgents: (): AgentProfile[] => [
    { id: "profile-1", name: "Revisor", role: "Revisão", instructions: "Explique em linguagem simples.", skillIds: ["skill-1"], provider: "codex", model: "não-enviar", createdAt: now, updatedAt: now },
  ],
};
const file = { kind: "file", projectId: "project-1", directoryId: "directory-1", path: "src/main.ts" };

async function workspace(run: (explorer: TaskFileExplorer, project: LocalProject) => Promise<void>) {
  const root = await mkdtemp(join(tmpdir(), "eleazar-chat-refs-"));
  try {
    await mkdir(join(root, "src"));
    await writeFile(join(root, "src", "main.ts"), "conteúdo não anexado");
    const project: LocalProject = { id: "project-1", name: "Exemplo", path: root, isolation: "direct", createdAt: now,
      directories: [{ id: "directory-1", name: "Principal", path: root, isGitRepository: false, createdAt: now }] };
    const service: Pick<ControlRoomService, "getProject"> = { getProject: (id) => id === project.id ? project : null };
    await run(new TaskFileExplorer(service as ControlRoomService), project);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

describe("explicit chat references", () => {
  it("canonicalizes paths, deduplicates, and does not read file contents", () => workspace(async (explorer) => {
    const result = await resolveChatReferences([
      { ...file, path: "./src\\main.ts", label: "rótulo não confiável" },
      file,
      { ...file, kind: "folder", path: "src" },
      { ...file, kind: "folder", path: "" }
    ], "project-1", { explorer, catalog });
    expect(result.references.map((item) => item.label)).toEqual(["Principal/src/main.ts", "Principal/src", "Principal"]);
    expect(result.context).toContain('"caminhoRelativo":"src/main.ts"');
    expect(result.context).not.toContain("conteúdo não anexado");
    expect(result.context).not.toContain("rótulo não confiável");
  }));

  it("rejects missing paths, kind mismatches, traversal, Git internals and scope mismatches", () => workspace(async (explorer) => {
    const deps = { explorer, catalog };
    for (const invalid of [
      { ...file, path: "src/faltando" }, { ...file, path: ".git/config" }, { ...file, path: "../atalho" },
      { ...file, path: "C:\\Windows\\file" }, { ...file, path: "src/main.ts:alias" }, { ...file, path: "src" },
      { ...file, directoryId: "other-root" }
    ]) {
      await expect(resolveChatReferences([invalid], "project-1", deps)).rejects.toThrow(/não está mais disponível/);
    }
    await expect(resolveChatReferences([file], null, deps)).rejects.toThrow(/pertencer ao projeto/);
    await expect(resolveChatReferences([file], "outro-projeto", deps)).rejects.toThrow(/pertencer ao projeto/);
  }));

  it("sends only explicitly selected catalog guidance, not provider, model or support files", () => workspace(async (explorer) => {
    const deps = { explorer, catalog };
    const result = await resolveChatReferences([{ kind: "skill", id: "skill-1" }, { kind: "profile", id: "profile-1" }], null, deps);
    expect(result.references.map((item) => item.label)).toEqual(["Revisão", "Revisor"]);
    expect(result.context).toContain("Primeiro confira os testes.");
    expect(result.context).toContain("Explique em linguagem simples.");
    expect(result.context).not.toContain("não-enviar");
    expect(result.context).not.toContain("codex");
    await expect(resolveChatReferences([{ kind: "skill", id: "removed" }], null, deps)).rejects.toThrow(/não existe mais/);
    await expect(resolveChatReferences([{ kind: "profile", id: "codex" }], null, deps)).rejects.toThrow(/não existe mais/);
    await expect(resolveChatReferences([{ kind: "profile", id: "profile-1" }, { kind: "profile", id: "another" }], null, deps)).rejects.toThrow(/apenas um perfil/);
  }));

  it("persists canonical references and revalidates them on explicit redirection without adding workspaces", () => workspace(async (explorer, project) => {
    const db = new SqliteControlRoomStore(join(project.path, "conversation.sqlite"));
    const respond = vi.fn(async (turn: ConversationTurn) => ({ text: turn.mode === "chat" ? `Isso é uma tarefa.\n${redirectMarker}` : '{"reply":"Pedido recebido","proposals":[]}' }));
    try {
      db.createProject(project);
      const fixedWorkspace = { cwd: project.path, additionalDirectories: [] };
      const service = new ConversationService(db, { respond }, {
        workspace: () => fixedWorkspace,
        catalog: () => ({ projects: [project], agents: [] }),
        resolveReferences: (input, projectId) => resolveChatReferences(input, projectId, { explorer, catalog }),
      });
      const conversation = service.create({ projectId: project.id });
      await service.sendInput(conversation.id, "Ajuste este arquivo", "chat", { references: [file] });
      await vi.waitFor(() => expect(service.isActive(conversation.id)).toBe(false));
      const messages = service.get(conversation.id).messages;
      expect(messages[0]?.references).toEqual([{ ...file, label: "Principal/src/main.ts", revision: expect.any(String) }]);
      let turn = respond.mock.calls.at(-1)?.[0];
      expect(turn?.workspace).toBe(fixedWorkspace);
      expect(turn?.prompt).toContain('"caminhoRelativo":"src/main.ts"');
      expect(turn?.prompt).not.toContain("conteúdo não anexado");

      await rm(join(project.path, "src", "main.ts"));
      await expect(service.redirectInput(conversation.id, messages[1]!.id)).rejects.toThrow(/não está mais disponível/);
      expect(respond).toHaveBeenCalledTimes(1);
      await writeFile(join(project.path, "src", "main.ts"), "alterado mas não anexado");
      await expect(service.redirectInput(conversation.id, messages[1]!.id)).rejects.toThrow(/mudou depois da seleção/);
      await service.sendInput(conversation.id, "Revise o arquivo atualizado", "chat", { references: [file] });
      await vi.waitFor(() => expect(service.isActive(conversation.id)).toBe(false));
      const updated = service.get(conversation.id).messages.slice(-2);
      await service.redirectInput(conversation.id, updated[1]!.id);
      await vi.waitFor(() => expect(service.isActive(conversation.id)).toBe(false));
      turn = respond.mock.calls.at(-1)?.[0];
      expect(turn?.workspace).toBeNull();
      expect(turn?.prompt).toContain('"caminhoRelativo":"src/main.ts"');
      expect(turn?.prompt).not.toContain("alterado mas não anexado");
      expect(service.get(conversation.id).messages.at(-2)?.references).toEqual(updated[0]?.references);
    } finally {
      db.close();
    }
  }));

  it("maps explicitly selected profiles and skills to task guidance without picking a provider", () => workspace(async (explorer, project) => {
    const scope = { projectId: project.id, directoryIds: [file.directoryId] };
    const deps = { explorer, catalog };
    const chosen = [file, { kind: "skill", id: "skill-1" }, { kind: "profile", id: "profile-1" }];
    const result = await resolveProposalChatReferences(chosen, scope, deps);
    expect(result).toMatchObject({ agentProfileId: "profile-1", skillIds: ["skill-1"], paths: [{ kind: "file", directoryId: file.directoryId, path: "src/main.ts" }] });
    expect(result).not.toHaveProperty("provider");
    expect(result).not.toHaveProperty("model");
    await expect(resolveProposalChatReferences(chosen, { ...scope, directoryIds: [] }, deps)).rejects.toThrow(/fora das pastas confirmadas/);
    await expect(resolveProposalChatReferences(chosen, { ...scope, projectId: "p2" }, deps)).rejects.toThrow(/fora das pastas confirmadas/);
    await expect(resolveProposalChatReferences([...chosen, { kind: "profile", id: "profile-2" }], scope, deps)).rejects.toThrow(/apenas um perfil/);
    await rm(join(project.path, "src", "main.ts"));
    await expect(resolveProposalChatReferences(chosen, scope, deps)).rejects.toThrow(/não está mais disponível/);
  }));

  it("keeps chat task profiles as guidance only after reopening SQLite, while normal tasks retain profile defaults", () => workspace(async (_explorer, project) => {
    const database = join(project.path, "tasks.sqlite");
    let store = new SqliteControlRoomStore(database);
    try {
      store.createProject(project);
      const catalog = new SkillCatalog(store);
      const profile = catalog.createAgent({ name: "Guia de revisão", instructions: "Relate a verificação em português.", provider: "claude" });
      const service = createLocalControlRoomService(store);
      const ordinaryTask = service.createTask({ projectId: project.id, title: "Tarefa normal", prompt: "Revise o código", agentProfileId: profile.id });
      const fromChat = service.createTask({ projectId: project.id, title: "Tarefa do chat", prompt: "Revise o código", agentProfileId: profile.id, profileGuidanceOnly: true });
      store.close();
      store = new SqliteControlRoomStore(database);
      expect(store.getTask(ordinaryTask.id)).not.toHaveProperty("profileGuidanceOnly");
      expect(store.getTask(fromChat.id)).toMatchObject({ agentProfileId: profile.id, profileGuidanceOnly: true });

      const route = vi.fn(async (input: RouteRequest): Promise<RouteDecision> => ({ taskKind: input.taskKind ?? "unknown", selected: input.preferredProvider ?? "codex", candidates: [] }));
      const runner: ControlRoomTaskRunner = {
        router: { route },
        run: async (_request, provider) => ({ route: { taskKind: "planning", selected: provider ?? null, candidates: [] },
          result: { provider: provider ?? "codex", status: "success", response: "Verificado", durationMs: 1 } }),
      };
      const executor = new ControlRoomTaskExecutor(createLocalControlRoomService(store), runner, acpRegistry());
      await executor.start(fromChat.id);
      await vi.waitFor(() => expect(store.getTask(fromChat.id)?.status).toBe("completed"));
      expect(route.mock.calls[0]?.[0]).not.toHaveProperty("preferredProvider");
      expect(route.mock.calls[0]?.[0].prompt).toContain("Relate a verificação em português.");
      expect(store.listExecutions(fromChat.id)[0]?.provider).toBe("codex");

      await executor.start(ordinaryTask.id);
      await vi.waitFor(() => expect(store.getTask(ordinaryTask.id)?.status).toBe("completed"));
      expect(route.mock.calls[1]?.[0].preferredProvider).toBe("claude");
      expect(store.listExecutions(ordinaryTask.id)[0]?.provider).toBe("claude");
    } finally { store.close(); }
  }));
});
