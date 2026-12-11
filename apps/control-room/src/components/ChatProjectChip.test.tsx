import { render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it } from "vitest";

import type { ControlRoomClient, Conversation, ConversationMessage, Project } from "../services/contracts.js";
import { ChatPage, type ChatFacts } from "./ChatPage.js";
import { chooseOption, openOptions, selectValue } from "../test-utils/chooseOption.js";

const at = "2026-01-01T00:00:00.000Z";
const projectOf = (id: string, name: string, autoDelegate = false): Project => ({ id, name, path: `C:/${id}`, isolation: "direct", autoDelegate, createdAt: at,
  directories: [{ id: `${id}-root`, name: "Principal", path: `C:/${id}`, isGitRepository: true, createdAt: at }] });
const projects = [projectOf("p1", "Eleazar"), projectOf("p2", "Portal do cliente", true)];
const facts = (list: Project[] = projects): ChatFacts => ({ projects: list, providers: [], tasks: [], actions: [], pullRequests: [], runs: [] });
const message: ConversationMessage = { id: "m1", conversationId: "c1", role: "user", mode: "coordinator", content: "Oi", status: "done", kind: "text",
  proposals: [], error: null, createdAt: at, updatedAt: at };
const conversation: Conversation = { id: "c1", space: "code", projectId: "p2", title: "Ajustes", createdAt: at, updatedAt: at };
const client = {
  getConversationSpaceSettings: async () => ({ space: "code", defaultMode: "coordinator", model: null, activeModel: null, models: [] }),
  listConversations: async () => [conversation],
  getConversation: async () => ({ conversation, messages: [message], lastEventId: null }),
  streamConversationEvents: () => new Promise<void>(() => undefined),
  listSkills: async () => [],
  listAgents: async () => [],
} as unknown as ControlRoomClient;
const page = (props: Partial<Parameters<typeof ChatPage>[0]> = {}) =>
  <ChatPage client={client} conversationId={null} facts={facts()} busy={false} onExecute={() => {}} onAdjust={() => {}} onError={() => {}} {...props} />;

describe("project chip of the chat composer", () => {
  it("starts without a project and lists the projects with a search field", async () => {
    const user = userEvent.setup();
    render(page());
    const trigger = screen.getByRole("button", { name: "Projeto e Área" });
    expect(trigger).toHaveTextContent("Sem projeto");
    await user.click(trigger);
    const chip = screen.getByRole("combobox", { name: "Projeto da conversa" });
    expect(chip).toHaveTextContent("Sem projeto");
    expect(chip.closest(".chat-composer-footer")).not.toBeNull();
    expect(screen.queryByRole("combobox", { name: "Projeto" })).not.toBeInTheDocument();
    expect((await openOptions(user, chip)).map((option) => option.textContent)).toEqual(["Sem projetoA conversa pode abranger as pastas cadastradas", "Eleazar", "Portal do cliente"]);
    await user.keyboard("{Escape}");
    expect(screen.getByText("Alguns projetos podem delegar automaticamente.")).toBeInTheDocument();
  });

  it("pins the chosen project and updates the single hint", async () => {
    const user = userEvent.setup();
    render(page());
    await user.click(screen.getByRole("button", { name: "Projeto e Área" }));
    await chooseOption(user, "Projeto da conversa", "Portal do cliente");
    const chip = screen.getByRole("combobox", { name: "Projeto da conversa" });
    expect(selectValue(chip)).toBe("p2");
    expect(chip).toHaveTextContent("Portal do cliente");
    expect(screen.getByText("Delegação automática ativa neste projeto.")).toBeInTheDocument();
    await chooseOption(user, "Modo da mensagem", "Perguntar sobre o projeto");
    expect(screen.getByText("Só leitura: nenhuma tarefa será criada.")).toBeInTheDocument();
    expect(document.querySelectorAll(".chat-composer-hint")).toHaveLength(1);
  });

  it("filters long project lists", async () => {
    const user = userEvent.setup();
    const many = Array.from({ length: 7 }, (_, index) => projectOf(`p${index}`, `Projeto ${index}`));
    render(page({ facts: facts([...many, projectOf("x", "Xadrez")]) }));
    await user.click(screen.getByRole("button", { name: "Projeto e Área" }));
    await user.click(screen.getByRole("combobox", { name: "Projeto da conversa" }));
    await user.type(screen.getByRole("searchbox", { name: "Buscar projeto" }), "xad");
    expect(within(screen.getByRole("listbox")).getAllByRole("option").map((option) => option.textContent)).toEqual(["Xadrez"]);
    await user.keyboard("{Enter}");
    expect(selectValue(screen.getByRole("combobox", { name: "Projeto da conversa" }))).toBe("x");
  });

  it("locks the project once the conversation has messages and offers a new conversation in it", async () => {
    render(page({ conversationId: "c1" }));
    expect(await screen.findByText("Oi")).toBeInTheDocument();
    expect(screen.queryByRole("combobox", { name: "Projeto da conversa" })).not.toBeInTheDocument();
    await userEvent.click(await screen.findByRole("button", { name: "Projeto e Área" }));
    const chip = await screen.findByTitle(/Esta conversa usa o projeto Portal do cliente/);
    expect(chip).toHaveTextContent("Portal do cliente");
    expect(screen.getByRole("link", { name: "Nova conversa neste projeto" })).toHaveAttribute("href", "#/projects/p2/chat");
  });

  it("locks the project fixed by the route, without a duplicate in the heading", async () => {
    render(page({ projectId: "p2" }));
    expect(screen.queryByRole("combobox", { name: "Projeto da conversa" })).not.toBeInTheDocument();
    expect(screen.getAllByText("Portal do cliente")).toHaveLength(1);
    await userEvent.click(screen.getByRole("button", { name: "Projeto e Área" }));
    expect(screen.getByTitle(/Esta conversa usa o projeto Portal do cliente/)).toBeInTheDocument();
    expect(screen.queryByRole("link", { name: "Nova conversa neste projeto" })).not.toBeInTheDocument();
  });

  it("shows no chip when there is no project to choose", () => {
    render(page({ facts: facts([]) }));
    expect(screen.queryByRole("combobox", { name: "Projeto da conversa" })).not.toBeInTheDocument();
    expect(screen.getByText("Sem projeto")).toBeInTheDocument();
  });
});
