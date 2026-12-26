import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, expect, it, vi } from "vitest";

import { ChatPage } from "./ChatPage.js";
import { CoordinationPanel } from "./Coordination.js";
import { ProjectMemoryReview } from "./ProjectMemory.js";
import { chooseOption } from "../test-utils/chooseOption.js";
import type { ControlRoomClient, CoordinationView, Project, ProjectMemoryView, SaveMemoryInput } from "../services/contracts.js";

const at = "2026-12-26T12:00:00.000Z";
const haiku = { provider: "claude", model: "haiku" } as const;
const area = { id: "a1", projectId: "p1", directoryId: "base", name: "Interface", path: "apps/ui" };
const source = { conversationId: "c1", coordinationId: "k1", runId: "r1", revision: 2, subtaskId: "s1", title: "Riscos", files: ["src/a.ts"], available: true };
const memory = (id: string, patch: Partial<ProjectMemoryView> = {}): ProjectMemoryView => ({ id, projectId: "p1", areaId: null, kind: "decision", text: `Texto ${id}`, status: "pending", version: 1,
  sources: [source], createdAt: at, updatedAt: at, ...patch });
const groupOptions = { demo: false, live: false, providers: [], cli: { state: "available" as const, providers: [
  { id: "claude" as const, label: "Claude", available: true, models: [{ id: "haiku", name: "Haiku" }] }] } };
const draft: CoordinationView = { id: "k1", conversationId: "c1", request: "Analise", references: [], revision: 2, status: "draft", notice: null, createdAt: at, updatedAt: at, runs: [],
  plan: { coordinator: haiku, subtasks: [{ id: "s1", title: "Riscos", objective: "Listar", scope: "Texto", criteria: ["Cita"], dependsOn: [], participant: haiku }] } };

beforeEach(() => { window.sessionStorage.clear(); window.localStorage.clear(); });

it("reviews suggestions apart from approved memories, with scope, sources and versions", async () => {
  const items = [memory("m1"), memory("m2", { status: "approved", version: 3, sources: [{ ...source, available: false }] }), memory("m3", { status: "discarded" })];
  const saveProjectMemory = vi.fn(async (_project: string, id: string, input: SaveMemoryInput) => {
    const { expectedVersion, ...values } = input;
    return { ...items.find((item) => item.id === id)!, ...values, version: expectedVersion + 1 };
  });
  const client = { listProjectMemories: vi.fn(async () => items), saveProjectMemory } as unknown as ControlRoomClient;
  render(<ProjectMemoryReview client={client} projectId="p1" areas={[area]} />);
  const user = userEvent.setup();
  const pending = await screen.findByRole("region", { name: "Sugestões pendentes" });
  const approved = screen.getByRole("region", { name: "Memórias aprovadas" });
  expect(within(pending).getAllByRole("article")).toHaveLength(1);
  expect(within(pending).getByRole("link", { name: /Riscos/ })).toHaveAttribute("href", "#/chat/c1?coordination=k1");
  expect(within(approved).getByText(/Fonte removida/)).toBeInTheDocument();

  const text = within(pending).getByRole("textbox", { name: "Texto da memória" });
  await user.clear(text);
  await user.type(text, "Decisão revisada");
  await user.selectOptions(within(pending).getByRole("combobox", { name: "Escopo da memória" }), "a1");
  await user.click(within(pending).getByRole("button", { name: "Aprovar" }));
  expect(saveProjectMemory).toHaveBeenCalledExactlyOnceWith("p1", "m1", { expectedVersion: 1, kind: "decision", text: "Decisão revisada", areaId: "a1", status: "approved" });
  expect(await within(approved).findByRole("article", { name: "Decisão: Decisão revisada" })).toBeInTheDocument();
  expect(within(pending).queryByRole("article")).toBeNull();
  await user.click(within(within(approved).getByRole("article", { name: "Decisão: Texto m2" })).getByRole("button", { name: "Descartar" }));
  expect(saveProjectMemory).toHaveBeenLastCalledWith("p1", "m2", { expectedVersion: 3, kind: "decision", text: "Texto m2", areaId: null, status: "discarded" });
});

it("keeps the edit on screen when another window changed the memory", async () => {
  const client = { listProjectMemories: vi.fn(async () => [memory("m1")]),
    saveProjectMemory: vi.fn(async () => { throw new Error("A memória mudou em outra janela. Recarregue antes de salvar."); }) } as unknown as ControlRoomClient;
  render(<ProjectMemoryReview client={client} projectId="p1" areas={[]} />);
  const user = userEvent.setup();
  await user.type(await screen.findByRole("textbox", { name: "Texto da memória" }), " editado");
  await user.click(screen.getByRole("button", { name: "Salvar sem aprovar" }));
  expect(await screen.findByRole("alert")).toHaveTextContent("outra janela");
  expect(screen.getByRole("textbox", { name: "Texto da memória" })).toHaveValue("Texto m1 editado");
});

it("adds a memory to a revision only by choice and renews the consent", async () => {
  const usable = memory("m2", { status: "approved", version: 3 });
  const saveCoordinationPlan = vi.fn(async (_conversation: string, _id: string, _input: object): Promise<CoordinationView> => ({ ...draft, revision: 3,
    memories: [{ id: "m2", version: 3, kind: "decision", areaId: null, text: usable.text }] }));
  const listUsableMemories = vi.fn(async () => [usable]);
  const client = { listCoordinations: vi.fn(async () => [draft]), getGroupChatOptions: vi.fn(async () => groupOptions), listUsableMemories, saveCoordinationPlan } as unknown as ControlRoomClient;
  render(<CoordinationPanel client={client} conversationId="c1" projectId="p1" areaId="a1" version={0} onError={() => {}} />);
  const user = userEvent.setup();
  const choice = await screen.findByRole("checkbox", { name: /Decisão: Texto m2/ });
  expect(listUsableMemories).toHaveBeenCalledWith("p1", "a1");
  expect(choice).not.toBeChecked();
  const consent = () => screen.getByRole("checkbox", { name: /Aprovo a revisão/ });
  await waitFor(() => expect(consent()).toBeEnabled());
  await user.click(consent());
  await user.click(choice);
  expect(consent()).not.toBeChecked();
  expect(consent()).toBeDisabled();
  await user.click(screen.getByRole("button", { name: "Salvar nova revisão" }));
  expect(saveCoordinationPlan).toHaveBeenCalledExactlyOnceWith("c1", "k1", { expectedRevision: 2, plan: draft.plan, memories: [{ id: "m2", version: 3 }] });
  expect(await screen.findByRole("checkbox", { name: /Aprovo a revisão 3.*1 memória\(s\) selecionada\(s\)/ })).not.toBeChecked();
  expect(screen.getByText("Memórias desta revisão (1)")).toBeInTheDocument();
});

it("warns about a selected version that is no longer approved", async () => {
  const stale: CoordinationView = { ...draft, memories: [{ id: "m2", version: 1, kind: "decision", areaId: null, text: "Texto antigo" }] };
  const client = { listCoordinations: vi.fn(async () => [stale]), getGroupChatOptions: vi.fn(async () => groupOptions),
    listUsableMemories: vi.fn(async () => [memory("m2", { status: "approved", version: 2 })]) } as unknown as ControlRoomClient;
  render(<CoordinationPanel client={client} conversationId="c1" projectId="p1" version={0} onError={() => {}} />);
  expect(await screen.findByText(/mudaram ou não estão mais aprovadas/)).toBeInTheDocument();
  expect(screen.getByRole("checkbox", { name: /Texto m2/ })).not.toBeChecked();
  await userEvent.setup().click(screen.getByRole("button", { name: "Remover memórias desatualizadas" }));
  expect(screen.queryByText(/mudaram ou não estão mais aprovadas/)).toBeNull();
});

it("suggests memories from a finished run and shows the versions it used", async () => {
  const finished: CoordinationView = { ...draft, status: "finished", runs: [{ id: "r1", coordinationId: "k1", revision: 2, plan: draft.plan, references: [], status: "done", startedAt: at, finishedAt: at, report: null,
    memories: [{ id: "m2", version: 3, kind: "convention", areaId: null, text: "Usar ESM" }],
    results: [{ subtaskId: "s1", status: "done", content: "Resposta", error: null, startedAt: at, finishedAt: at }] }] };
  const suggestMemories = vi.fn(async (..._input: unknown[]) => ({ created: 2, existing: 1 }));
  const client = { listCoordinations: vi.fn(async () => [finished]), getGroupChatOptions: vi.fn(async () => groupOptions), suggestMemories } as unknown as ControlRoomClient;
  render(<CoordinationPanel client={client} conversationId="c1" projectId="p1" version={0} onError={() => {}} />);
  expect(await screen.findByText("Convenção, versão 3: Usar ESM")).toBeInTheDocument();
  expect(suggestMemories).not.toHaveBeenCalled();
  await userEvent.setup().click(screen.getByRole("button", { name: "Sugerir memórias" }));
  expect(suggestMemories).toHaveBeenCalledExactlyOnceWith("c1", "k1", "r1");
  expect(await screen.findByText(/2 sugestão\(ões\) nova\(s\) para revisar e 1 já registrada/)).toBeInTheDocument();
  expect(screen.getByRole("link", { name: "Revisar na Memória" })).toHaveAttribute("href", "#/projects/p1/brief");
});

it("sends the chosen memories with a new plan and asks for consent again after a change", async () => {
  window.history.replaceState(null, "", "#/chat?space=code&project=p1");
  const project: Project = { id: "p1", name: "Eleazar", path: "C:/dev/eleazar", isolation: "worktree", createdAt: at,
    directories: [{ id: "base", name: "Código", path: "C:/dev/eleazar", isGitRepository: true, createdAt: at }] };
  const createCoordination = vi.fn(async (..._input: unknown[]) => draft);
  const listUsableMemories = vi.fn(async () => [memory("m2", { status: "approved", version: 3 })]);
  const client = {
    getConversationSpaceSettings: vi.fn(async () => ({ space: "code", defaultMode: "coordinator", model: null, activeModel: null, models: [] })),
    listConversations: vi.fn(async () => []), listProjectAreas: vi.fn(async () => []), getGroupChatOptions: vi.fn(async () => groupOptions), listCoordinations: vi.fn(async () => []),
    createConversation: vi.fn(async () => ({ id: "c1", projectId: "p1", space: "code", title: "Nova conversa", createdAt: at, updatedAt: at })), createCoordination, listUsableMemories
  } as unknown as ControlRoomClient;
  render(<ChatPage client={client} conversationId={null} requestedSpace="code" busy={false}
    facts={{ projects: [project], tasks: [], runs: [], actions: [], pullRequests: [], providers: [] }} onExecute={() => {}} onAdjust={() => {}} onError={() => {}} />);
  const user = userEvent.setup();
  await chooseOption(user, "Modo da mensagem", "Coordenar modelos");
  const choice = await screen.findByRole("checkbox", { name: /Decisão: Texto m2/ });
  expect(listUsableMemories).toHaveBeenCalledWith("p1", null);
  await user.type(screen.getByRole("textbox", { name: "Mensagem" }), "Analise");
  await waitFor(() => expect(screen.getByRole("option", { name: "Claude · Haiku" })).toBeInTheDocument());
  await user.selectOptions(screen.getByRole("combobox", { name: "Modelo coordenador" }), "Claude · Haiku");
  const consent = screen.getByRole("checkbox", { name: /Confirmo o envio do pedido/ });
  await user.click(consent);
  await user.click(choice);
  expect(consent).not.toBeChecked();
  await user.click(consent);
  await user.click(screen.getByRole("button", { name: "Enviar" }));
  await waitFor(() => expect(createCoordination).toHaveBeenCalledExactlyOnceWith("c1", { id: expect.any(String), text: "Analise", references: [],
    memories: [{ id: "m2", version: 3 }], coordinator: haiku, draft: "model", confirmExternal: true }));
});
