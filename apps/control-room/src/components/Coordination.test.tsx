import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, expect, it, vi } from "vitest";
import { ChatPage } from "./ChatPage.js";
import { CoordinationPanel } from "./Coordination.js";
import { chooseOption } from "../test-utils/chooseOption.js";
import type { ControlRoomClient, Conversation, CoordinationView, Project } from "../services/contracts.js";

const at = "2026-12-24T12:00:00.000Z";
const project: Project = { id: "p1", name: "Eleazar", path: "C:/dev/eleazar", isolation: "worktree", createdAt: at,
  directories: [{ id: "base", name: "Código", path: "C:/dev/eleazar", isGitRepository: true, createdAt: at }] };
const conversation: Conversation = { id: "c1", projectId: project.id, space: "code", title: "Nova conversa", createdAt: at, updatedAt: at };
const haiku = { provider: "claude", model: "haiku" } as const;
const sonnet = { provider: "claude", model: "sonnet" } as const;
const groupOptions = { demo: false, live: false, providers: [], cli: { state: "available" as const, providers: [
  { id: "claude" as const, label: "Claude", available: true, models: [{ id: "haiku", name: "Haiku" }, { id: "sonnet", name: "Sonnet" }] },
  { id: "codex" as const, label: "Codex", available: false, reason: "Ainda permite ferramentas." }
] } };
const draft: CoordinationView = { id: "k1", conversationId: "c1", request: "Analise a arquitetura", references: [], revision: 2, status: "draft", notice: null, createdAt: at, updatedAt: at, runs: [],
  plan: { coordinator: haiku, subtasks: [
    { id: "s1", title: "Riscos", objective: "Listar riscos", scope: "Texto", criteria: ["Cita riscos"], dependsOn: [], participant: haiku },
    { id: "s2", title: "Proposta", objective: "Propor", scope: "Texto", criteria: ["É viável"], dependsOn: ["s1"], participant: sonnet }
  ] } };
const finished: CoordinationView = { ...draft, status: "finished", runs: [{ id: "r1", coordinationId: "k1", revision: 2, plan: draft.plan, references: [], status: "partial", startedAt: at, finishedAt: at,
  results: [{ subtaskId: "s1", status: "done", content: "Há dois riscos.", error: null, startedAt: at, finishedAt: at },
    { subtaskId: "s2", status: "failed", content: "", error: "A resposta deste participante não chegou.", startedAt: at, finishedAt: at }],
  report: { source: "model", author: haiku, summary: "Síntese das respostas", divergences: [], error: null,
    criteria: [{ subtaskId: "s1", criterion: "Cita riscos", status: "met", note: "" }, { subtaskId: "s2", criterion: "É viável", status: "unverified", note: "" }],
    gaps: [{ subtaskId: "s2", status: "failed", reason: "A resposta deste participante não chegou." }] } }] };

beforeEach(() => { window.sessionStorage.clear(); window.localStorage.clear(); });

it("requires a coordinator and consent before asking for a plan, and never uses the normal chat", async () => {
  window.history.replaceState(null, "", "#/chat?space=code&project=p1");
  const createCoordination = vi.fn(async (..._input: unknown[]) => draft);
  const client = {
    getConversationSpaceSettings: vi.fn(async () => ({ space: "code", defaultMode: "coordinator", model: null, activeModel: null, models: [] })),
    listConversations: vi.fn(async () => []), listProjectAreas: vi.fn(async () => []), createConversation: vi.fn(async () => conversation),
    getGroupChatOptions: vi.fn(async () => groupOptions), listCoordinations: vi.fn(async () => []), createCoordination, sendConversationMessage: vi.fn()
  } as unknown as ControlRoomClient;
  render(<ChatPage client={client} conversationId={null} requestedSpace="code" busy={false}
    facts={{ projects: [project], tasks: [], runs: [], actions: [], pullRequests: [], providers: [] }}
    onExecute={() => {}} onAdjust={() => {}} onError={() => {}} />);
  const user = userEvent.setup();
  await chooseOption(user, "Modo da mensagem", "Coordenar modelos");
  expect(await screen.findByText(/Ainda permite ferramentas/)).toBeVisible();
  await user.type(screen.getByRole("textbox", { name: "Mensagem" }), "Analise a arquitetura");
  await user.selectOptions(screen.getByRole("combobox", { name: "Modelo coordenador" }), "Claude · Haiku");
  expect(screen.queryByRole("option", { name: /Codex/ })).toBeNull();
  const send = screen.getByRole("button", { name: "Enviar" });
  expect(send).toBeDisabled();
  const consent = screen.getByRole("checkbox", { name: /Confirmo o envio do pedido/ });
  await user.click(consent);
  await user.type(screen.getByRole("textbox", { name: "Mensagem" }), "!");
  expect(consent).not.toBeChecked();
  await user.click(consent);
  await user.click(send);
  await waitFor(() => expect(createCoordination).toHaveBeenCalledExactlyOnceWith("c1", {
    id: expect.any(String), text: "Analise a arquitetura!", references: [], coordinator: haiku, draft: "model", confirmExternal: true
  }));
  expect(client.createConversation).toHaveBeenCalledWith({ projectId: "p1" });
  expect(client.sendConversationMessage).not.toHaveBeenCalled();
});

it("saves edits as a new revision and approves only the saved one", async () => {
  const saveCoordinationPlan = vi.fn(async (_conversation: string, _id: string, input: { plan: CoordinationView["plan"] }) => ({ ...draft, revision: 3, plan: input.plan }));
  const approveCoordination = vi.fn(async (..._input: unknown[]) => finished);
  const client = { listCoordinations: vi.fn(async () => [draft]), getGroupChatOptions: vi.fn(async () => groupOptions), saveCoordinationPlan, approveCoordination } as unknown as ControlRoomClient;
  render(<CoordinationPanel client={client} conversationId="c1" version={0} onError={() => {}} />);
  const user = userEvent.setup();
  const title = await screen.findByRole("textbox", { name: "Título da subtarefa 1" });
  const consent = () => screen.getByRole("checkbox", { name: /Aprovo a revisão/ });
  await waitFor(() => expect(consent()).toBeEnabled());
  await user.click(consent());
  await user.type(title, " técnicos");
  expect(consent()).not.toBeChecked();
  expect(consent()).toBeDisabled();
  expect(screen.getByRole("button", { name: /Aprovar revisão 2/ })).toBeDisabled();
  await user.click(screen.getByRole("button", { name: "Salvar nova revisão" }));
  await waitFor(() => expect(saveCoordinationPlan).toHaveBeenCalledWith("c1", "k1", { expectedRevision: 2,
    plan: { ...draft.plan, subtasks: [{ ...draft.plan.subtasks[0], title: "Riscos técnicos" }, draft.plan.subtasks[1]] } }));
  expect(approveCoordination).not.toHaveBeenCalled();
  const approve = await screen.findByRole("button", { name: "Aprovar revisão 3 e executar" });
  expect(approve).toBeDisabled();
  await user.click(consent());
  await user.click(approve);
  await waitFor(() => expect(approveCoordination).toHaveBeenCalledExactlyOnceWith("c1", "k1", { revision: 3, confirmExternal: true }));
});

it("shows authorship, gaps and criteria, and cancels a chosen subtask while running", async () => {
  const running: CoordinationView = { ...finished, id: "k2", status: "running", runs: [{ ...finished.runs[0]!, id: "r2", status: "running", report: null, finishedAt: null,
    results: [finished.runs[0]!.results[0]!, { subtaskId: "s2", status: "running", content: "Resposta parcial", error: null, startedAt: at, finishedAt: null }] }] };
  const cancelCoordination = vi.fn(async (..._input: unknown[]) => running);
  const client = { listCoordinations: vi.fn(async () => [finished, running]), getGroupChatOptions: vi.fn(async () => groupOptions), cancelCoordination } as unknown as ControlRoomClient;
  render(<CoordinationPanel client={client} conversationId="c1" version={0} onError={() => {}} />);
  const user = userEvent.setup();
  expect(await screen.findByRole("heading", { name: "Consolidação por Claude · haiku" })).toBeInTheDocument();
  expect(screen.getByText("Síntese das respostas")).toBeInTheDocument();
  expect(screen.getByText("Não verificado:")).toBeInTheDocument();
  expect(screen.getByText("Proposta (Claude · sonnet): Falhou")).toBeInTheDocument();
  expect(screen.getByText("Resposta parcial")).toBeVisible();
  await user.click(screen.getByRole("button", { name: "Cancelar subtarefa Proposta" }));
  expect(cancelCoordination).toHaveBeenCalledExactlyOnceWith("c1", "k2", "s2");
});
