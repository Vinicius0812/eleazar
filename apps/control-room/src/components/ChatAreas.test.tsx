import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useEffect, useState } from "react";
import { beforeEach, expect, it, vi } from "vitest";
import { ChatPage, ProposalCard, chatRoute, type ChatFacts } from "./ChatPage.js";
import { chooseOption } from "../test-utils/chooseOption.js";
import type { ControlRoomClient, Conversation, ConversationMessage, Project, ProjectArea, ProviderStatus, Run, Task } from "../services/contracts.js";

const at = "2026-12-10T23:30:00.000Z";
const project: Project = { id: "p1", name: "Eleazar", path: "C:/dev/eleazar", isolation: "worktree", autoDelegate: true, createdAt: at,
  directories: [{ id: "base", name: "Código", path: "C:/dev/eleazar", isGitRepository: true, createdAt: at }] };
const area: ProjectArea = { id: "a1", projectId: project.id, directoryId: "base", name: "Interface", path: "apps/control-room" };
const api = { ...area, id: "a2", name: "Backend", path: "src" };
const conversation: Conversation = { id: "c1", projectId: project.id, areaId: area.id, space: "code", title: "Ajustar Interface", createdAt: at, updatedAt: at };
const facts: ChatFacts = { projects: [project], tasks: [], runs: [], actions: [], pullRequests: [], providers: [] };
beforeEach(() => { window.localStorage.clear(); window.sessionStorage.clear(); window.history.replaceState(null, "", "#/chat?space=code"); });

function mockClient(extra: Partial<ControlRoomClient> = {}) {
  return {
    getConversationSpaceSettings: vi.fn(async () => ({ space: "code", defaultMode: "coordinator", model: null, activeModel: null, models: [] })),
    listConversations: vi.fn(async (scope?: { areaId: string }) => scope?.areaId === area.id ? [conversation] : []),
    listProjectAreas: vi.fn(async () => [area, api]),
    listAreaFiles: vi.fn(async () => ({ entries: [{ path: "index.ts", kind: "file", revision: "current" }], truncated: false })),
    listSkills: vi.fn(async () => []), listAgents: vi.fn(async () => []), listProjectFiles: vi.fn(),
    createConversation: vi.fn(async () => conversation), getConversation: vi.fn(async () => ({ conversation, messages: [], lastEventId: null })),
    streamConversationEvents: vi.fn(() => new Promise<void>(() => undefined)),
    sendConversationMessage: vi.fn(async () => ({})), ...extra,
  } as unknown as ControlRoomClient;
}
function Harness({ client, onError = () => {} }: { client: ControlRoomClient; onError?(message: string): void }) {
  const [hash, setHash] = useState(window.location.hash);
  useEffect(() => {
    const update = () => setHash(window.location.hash);
    window.addEventListener("hashchange", update);
    return () => window.removeEventListener("hashchange", update);
  }, []);
  const route = chatRoute(hash)!;
  return <ChatPage client={client} conversationId={route.conversationId} requestedSpace={route.space} facts={facts}
    busy={false} onExecute={() => {}} onAdjust={() => {}} onError={onError} />;
}

it("selects an Area in Code, keeps a separate draft, and sends only scoped references", async () => {
  const user = userEvent.setup(); const client = mockClient(); render(<Harness client={client} />);
  await user.click(screen.getByRole("button", { name: "Projeto e Área" }));
  await chooseOption(user, "Projeto da conversa", "Eleazar");
  const message = screen.getByRole("textbox", { name: "Mensagem" });
  await user.type(message, "rascunho amplo");
  await user.click(screen.getByRole("button", { name: "Projeto e Área" }));
  await chooseOption(user, "Área da conversa", /Interface/);
  await waitFor(() => expect(message).toHaveValue(""));
  expect(window.location.hash).toContain("area=a1");
  expect(await screen.findByText(/O coordenador prepara uma proposta; a execução com edição/)).toBeInTheDocument();
  expect(screen.queryByRole("link", { name: /Tarefa detalhada/ })).not.toBeInTheDocument();
  await chooseOption(user, "Modo da mensagem", "Perguntar sobre o projeto");
  await user.click(screen.getByRole("button", { name: "Adicionar referência" }));
  expect(screen.queryByRole("button", { name: "Skills" })).not.toBeInTheDocument();
  await user.click(await screen.findByRole("button", { name: /index\.ts Arquivo/ }));
  await user.click(screen.getByRole("checkbox", { name: /Incluir o conteúdo/ }));
  await user.type(message, "Explique o arquivo");
  await user.click(screen.getByRole("button", { name: /Enviar/ }));
  await waitFor(() => expect(client.sendConversationMessage).toHaveBeenCalledWith("c1", "Explique o arquivo", "chat", {
    areaId: area.id, includeReferenceContents: true,
    references: [{ projectId: project.id, areaId: area.id, directoryId: area.directoryId, kind: "file", path: "index.ts", revision: "current" }]
  }));
  expect(client.createConversation).toHaveBeenCalledWith({ projectId: project.id, areaId: area.id });
  expect(client.listProjectFiles).not.toHaveBeenCalled();
  expect(client.listSkills).not.toHaveBeenCalled();
  expect(await screen.findByRole("button", { name: "Projeto e Área" })).toHaveTextContent(area.name);
  await waitFor(() => expect(client.listConversations).toHaveBeenLastCalledWith({ projectId: project.id, areaId: area.id }));
  expect(screen.queryByRole("combobox", { name: "Área da conversa" })).not.toBeInTheDocument();
  await user.click(screen.getByRole("button", { name: "Projeto e Área" }));
  expect(screen.getByRole("link", { name: "Nova conversa neste projeto" })).toHaveAttribute("href", "#/chat?space=code&project=p1&area=a1");
  // The longest flow of this file. Past the limit its body would keep typing into the next test's screen.
}, 15_000);

it("fails closed if an older server creates a conversation without the requested Area", async () => {
  window.history.replaceState(null, "", "#/chat?space=code&project=p1&area=a1");
  const onError = vi.fn();
  const client = mockClient({ createConversation: vi.fn(async () => ({ id: "wrong", projectId: project.id, space: "code" as const, title: "", createdAt: at, updatedAt: at })) });
  render(<Harness client={client} onError={onError} />);
  const user = userEvent.setup(); await user.type(screen.getByRole("textbox", { name: "Mensagem" }), "Não enviar fora");
  await waitFor(() => expect(screen.getByRole("button", { name: /Enviar/ })).toBeEnabled());
  await user.click(screen.getByRole("button", { name: /Enviar/ }));
  await waitFor(() => expect(onError).toHaveBeenCalledWith(expect.stringContaining("não confirmou")));
  expect(client.sendConversationMessage).not.toHaveBeenCalled();
  expect(screen.getByRole("textbox", { name: "Mensagem" })).toHaveValue("Não enviar fora");
});

it("creates and selects an Area from the project chat without sending a message", async () => {
  window.history.replaceState(null, "", "#/chat?space=code&project=p1");
  const createProjectArea = vi.fn(async () => ({ ...area, id: "a3", name: "Docs", path: "docs" }));
  const client = mockClient({ createProjectArea });
  const user = userEvent.setup(); render(<Harness client={client} />);
  await user.click(await screen.findByRole("button", { name: "Projeto e Área" }));
  await user.click(await screen.findByRole("button", { name: "Nova área" }));
  await user.type(screen.getByRole("textbox", { name: "Nome da área" }), "Docs");
  await user.type(screen.getByRole("textbox", { name: "Subpasta" }), "docs");
  await user.click(screen.getByRole("button", { name: "Criar e selecionar" }));
  await waitFor(() => expect(window.location.hash).toContain("area=a3"));
  expect(createProjectArea).toHaveBeenCalledWith("p1", { name: "Docs", path: "docs", directoryId: "base" });
  expect(client.createConversation).not.toHaveBeenCalled();
});

it("keeps a finished Area task's files, result and continuation in the chat card", async () => {
  window.history.replaceState(null, "", "#/chat/c1");
  const task: Task = { id: "t1", areaId: area.id, projectId: project.id, title: "Ajustar", prompt: "Ajuste", priority: "normal", status: "completed", kind: "implementation",
    targetDirectoryId: "base", directoryIds: ["base"], usesWorktree: true, worktreePath: null, createdAt: at, updatedAt: at };
  const run: Run = { id: "r1", taskId: task.id, provider: "claude", status: "completed", startedAt: at, finishedAt: at, summary: "ok", output: "Tudo pronto" };
  const message: ConversationMessage = { id: "m1", conversationId: conversation.id, role: "assistant", mode: "coordinator", kind: "proposals", status: "done", content: "", error: null, createdAt: at, updatedAt: at,
    proposals: [{ id: "prop1", areaId: area.id, projectId: project.id, targetDirectoryId: "base", directoryIds: ["base"], title: task.title, prompt: task.prompt, agent: "claude", status: "executed", taskId: task.id }] };
  const sendTaskMessage = vi.fn(async () => task);
  const file = { id: "f1", executionId: run.id, directoryId: "base", path: "apps/control-room/index.ts", kind: "modified" as const, additions: 1, deletions: 0 };
  const client = mockClient({
    getConversation: async () => ({ conversation, messages: [message], lastEventId: null, active: false }),
    getAreaTasks: async () => ({ tasks: [task], runs: [run] }),
    getExecutionDetail: async () => ({ execution: run, task, project, logs: [], history: [], files: [file, { ...file, id: "f2", path: "src/fora.ts" }] }),
    getAreaFileDiff: vi.fn(async () => ({ path: "index.ts", diff: "@@ -1 +1 @@\n-antes\n+depois", truncated: false, base: "worktree" as const })),
    sendTaskMessage,
  });
  render(<Harness client={client} />); const user = userEvent.setup();
  const result = await screen.findByText("Arquivos e resultado");
  expect(screen.queryByRole("link", { name: "Abrir tarefa" })).not.toBeInTheDocument();
  await user.click(result);
  expect(await screen.findByText("Tudo pronto")).toBeInTheDocument();
  await user.click(screen.getByRole("button", { name: "Revisar: index.ts" }));
  expect(await screen.findByText("depois")).toBeInTheDocument();
  expect(client.getAreaFileDiff).toHaveBeenCalledWith(task.id, run.id, file.id);
  expect(screen.queryByText(/fora\.ts/)).not.toBeInTheDocument();
  await user.type(screen.getByRole("textbox", { name: "Instrução para continuar a tarefa" }), "Faça mais um ajuste");
  await user.click(screen.getByRole("button", { name: "Continuar nesta Área" }));
  expect(sendTaskMessage).toHaveBeenCalledWith(task.id, "Faça mais um ajuste");
});

it("offers only Area-capable providers for execution after a tool-free consultation", async () => {
  const user = userEvent.setup();
  const eligible = { provider: "claude", label: "Claude", areaExecution: true, supportsAutonomy: true, transport: "acp",
    roles: { implementer: true, reviewer: false }, preferences: { enabled: true, automatic: true }, available: true, authenticated: true } as unknown as ProviderStatus;
  const other = { ...eligible, provider: "other", label: "Outro", areaExecution: undefined } as unknown as ProviderStatus;
  const client = mockClient({ getAutonomy: vi.fn(async () => ({ global: { profile: "supervised" as const, rules: {}, paths: [] }, project: null, area: null,
    effective: { profile: "supervised" as const, rules: { read: "allow" as const, create: "ask" as const, edit: "ask" as const }, paths: [] } })) });
  const onExecute = vi.fn();
  render(<ProposalCard proposal={{ id: "proposal-1", areaId: area.id, projectId: project.id, targetDirectoryId: area.directoryId,
    directoryIds: [area.directoryId], title: "Ajustar", prompt: "Ajustar arquivos", agent: "auto", status: "proposed", taskId: null }}
    facts={{ ...facts, providers: [eligible, other] }} busy={false} area={area} client={client}
    onExecute={onExecute} onAdjust={vi.fn()} onDismiss={vi.fn()} onPermission={vi.fn()} />);
  expect(await screen.findByText("Autonomia · Supervisionado")).toBeInTheDocument();
  expect(screen.getByText(/A consulta anterior não usou ferramentas/)).toBeInTheDocument();
  expect(screen.getByRole("button", { name: "Executar" })).toBeDisabled();
  await chooseOption(user, "Provedor da execução na Área", "claude");
  expect(screen.getByRole("button", { name: "Executar" })).toBeEnabled();
  await user.click(screen.getByRole("button", { name: "Executar" }));
  expect(onExecute).toHaveBeenCalledWith({ provider: "claude" });
});

it("reviews selected Markdown in the actual Area chat without sending a message or altering the draft", async () => {
  const user = userEvent.setup();
  const previewBrainContext = vi.fn(async () => ({ projectId: project.id, areaId: area.id, mode: "preview-only" as const,
    bytes: 70, digest: "b".repeat(64), context: "dados do piloto",
    items: [{ path: "Skills/Revisar.md", kind: "skill" as const, revision: "a".repeat(64), bytes: 8, content: "FICTICIO" }] }));
  const client = mockClient({
    listAreaFiles: vi.fn(async () => ({ entries: [{ path: "Skills/Revisar.md", kind: "file" as const, revision: "a".repeat(64) }], truncated: false })),
    previewBrainContext,
  });
  window.history.replaceState(null, "", "#/chat?space=code&project=p1&area=a1");
  render(<Harness client={client} />);
  await screen.findByText(/O coordenador prepara uma proposta/);
  await chooseOption(user, "Modo da mensagem", "Perguntar sobre o projeto");
  await user.type(screen.getByRole("textbox", { name: "Mensagem" }), "Rascunho preservado");
  await user.click(screen.getByRole("button", { name: "Adicionar referência" }));
  await user.click(await screen.findByRole("button", { name: /Skills\/Revisar\.md Arquivo/ }));
  expect(previewBrainContext).not.toHaveBeenCalled();
  await user.click(screen.getByRole("button", { name: "Revisar pacote de contexto" }));
  expect(await screen.findByText("Skill (nota): Skills/Revisar.md (8 bytes)")).toBeInTheDocument();
  expect(previewBrainContext).toHaveBeenCalledWith({ projectId: project.id, areaId: area.id }, [
    { projectId: project.id, areaId: area.id, directoryId: area.directoryId, kind: "file", path: "Skills/Revisar.md", revision: "a".repeat(64) }
  ]);
  expect(client.sendConversationMessage).not.toHaveBeenCalled();
  expect(client.createConversation).not.toHaveBeenCalled();
  expect(screen.getByRole("textbox", { name: "Mensagem" })).toHaveValue("Rascunho preservado");
  expect(screen.getByRole("checkbox", { name: /Incluir o conteúdo/ })).not.toBeChecked();
});
