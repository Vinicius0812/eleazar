import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useState } from "react";
import { describe, expect, it, vi } from "vitest";
import type { ChatReference } from "../services/chat-reference-types.js";
import type { ControlRoomClient, Conversation, ConversationMessage, Project, Skill } from "../services/contracts.js";
import { ChatPage } from "./ChatPage.js";
import { ChatReferences, chatMention } from "./ChatReferences.js";
import { chooseOption } from "../test-utils/chooseOption.js";

const at = "2026-01-01T00:00:00.000Z";
const project: Project = { id: "p1", name: "Eleazar", path: "C:/project", isolation: "direct", createdAt: at,
  directories: [{ id: "root", name: "Principal", path: "C:/project", isGitRepository: true, createdAt: at }] };
const root = { directoryId: "root", name: "Principal", path: "C:/project", mode: "direct" as const, branch: null, isGitRepository: true, base: "HEAD" };
const skill: Skill = { id: "s1", name: "Revisar código", slug: "revisar", content: "Leia o código", description: "", source: "eleazar", sourcePath: null,
  supportFiles: [], importedHash: null, createdAt: at, updatedAt: at };
const client = {
  listSkills: async () => [skill],
  listAgents: async () => [{ id: "a1", name: "Revisor", role: "Revisão", instructions: "", skillIds: [], provider: "codex", model: null, createdAt: at, updatedAt: at },
    { id: "a2", name: "Documentador", role: "Documentar", instructions: "", skillIds: [], provider: null, model: null, createdAt: at, updatedAt: at }],
  listProjectFiles: async (_project, _directory, path = "") => ({ root, path, entries: [{ path: "docs", name: "docs", type: "directory", size: null, change: null, changedBelow: 0 }], truncated: false }),
  searchProjectFiles: async (_project, _directory, query) => ({ root, query, paths: ["package.json"], truncated: false }),
} satisfies Pick<ControlRoomClient, "listSkills" | "listAgents" | "listProjectFiles" | "searchProjectFiles">;

function Picker({ query = null, scoped = true, onMentionDismiss = () => {}, onAttachImage }: { query?: string | null; scoped?: boolean; onMentionDismiss?: (selected: boolean) => void; onAttachImage?: () => void }) {
  const [value, setValue] = useState<ChatReference[]>([]);
  return <ChatReferences client={client as unknown as ControlRoomClient} project={scoped ? project : null}
    value={value} onChange={setValue} query={query} onMentionDismiss={onMentionDismiss} {...(onAttachImage ? { onAttachImage } : {})} />;
}

describe("chat reference picker", () => {
  it("finds a token without confusing it with an email", () => {
    expect(chatMention("veja @pack também", 10)).toEqual({ start: 5, end: 10, query: "pack" });
    expect(chatMention("meu@email", 9)).toBeNull();
    expect(chatMention("@palavra", 4)).toBeNull();
  });

  it("selects and removes typed references from the + picker", async () => {
    const user = userEvent.setup();
    render(<Picker scoped={false} />);
    await user.click(screen.getByRole("button", { name: "Adicionar referência" }));
    expect(screen.getByText(/escolha um projeto/)).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Perfis de agente" }));
    await user.click(await screen.findByRole("button", { name: /Revisor Perfil de agente/ }));
    expect(screen.getByText("Perfil de agente: Revisor")).toBeInTheDocument();
    expect(screen.queryByRole("region", { name: "Seletor de referências" })).not.toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Adicionar referência" }));
    expect(await screen.findByRole("button", { name: /Documentador Remova o perfil selecionado/ })).toBeDisabled();
    await user.click(screen.getByRole("button", { name: "Remover referência Revisor" }));
    expect(screen.queryByText("Perfil de agente: Revisor")).not.toBeInTheDocument();
  });

  it("uses @ text to find files only inside the selected project", async () => {
    const onMentionDismiss = vi.fn();
    render(<Picker query="pack" onMentionDismiss={onMentionDismiss} />);
    await userEvent.click(await screen.findByRole("button", { name: /package\.json Arquivo/ }));
    expect(screen.getByText("Arquivo: Principal/package.json")).toBeInTheDocument();
    expect(onMentionDismiss).toHaveBeenCalledWith(true);
  });

  it("offers image attachment via + and reaches it using the keyboard", async () => {
    const onAttachImage = vi.fn();
    const user = userEvent.setup();
    render(<Picker onAttachImage={onAttachImage} />);
    await user.tab();
    const button = screen.getByRole("button", { name: "Adicionar ao chat" });
    expect(button).toHaveFocus();
    await user.keyboard("{Enter}");
    expect(screen.getByRole("searchbox", { name: "Buscar referências" })).toHaveFocus();
    await user.keyboard("{ArrowDown}{Enter}");
    expect(onAttachImage).toHaveBeenCalledTimes(1);
    expect(button).toHaveAttribute("aria-expanded", "false");
  });

  it("pins the explicitly chosen project and submits @ selection as structured context", async () => {
    const user = userEvent.setup();
    window.location.hash = "#/chat";
    const conversation: Conversation = { id: "c1", space: "code", projectId: project.id, title: "Nova conversa", createdAt: at, updatedAt: at };
    const createConversation = vi.fn(async () => conversation);
    const message: ConversationMessage = { id: "m1", conversationId: "c1", role: "user", mode: "coordinator", content: "Veja", status: "done", kind: "text",
      proposals: [], error: null, createdAt: at, updatedAt: at };
    const sendConversationMessage = vi.fn(async () => ({ user: message, assistant: { ...message, role: "assistant" as const, id: "m2" } }));
    const configured = { ...client, listConversations: async () => [], createConversation, sendConversationMessage,
      getConversationSpaceSettings: async () => ({ space: "code", defaultMode: "coordinator", model: null, activeModel: null, models: [] }) } as unknown as ControlRoomClient;
    const onError = vi.fn();
    render(<ChatPage client={configured} conversationId={null} facts={{ projects: [project], providers: [], tasks: [], actions: [], pullRequests: [], runs: [] }}
      busy={false} onExecute={() => {}} onAdjust={() => {}} onError={onError} />);
    await user.click(screen.getByRole("button", { name: "Projeto e Área" }));
    await chooseOption(user, "Projeto da conversa", project.id);
    const textarea = screen.getByRole("textbox", { name: "Mensagem" });
    await user.type(textarea, "Veja @pack");
    await screen.findByRole("button", { name: /package\.json Arquivo/ });
    await user.keyboard("{ArrowDown}{Enter}");
    expect(screen.getByText("Arquivo: Principal/package.json")).toBeInTheDocument();
    expect(textarea).toHaveValue("Veja ");
    await user.click(screen.getByRole("button", { name: "Enviar" }));
    await waitFor(() => expect(sendConversationMessage).toHaveBeenCalledWith("c1", "Veja", "coordinator", { references: [
      { kind: "file", projectId: project.id, directoryId: "root", path: "package.json", label: "Principal/package.json" },
    ] }));
    expect(createConversation).toHaveBeenCalledWith({ projectId: project.id });
    expect(onError).not.toHaveBeenCalled();
  });
});
