import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import { CoordinationPanel } from "./Coordination.js";
import { OrchestrationPage } from "./OrchestrationPage.js";
import { chooseOption } from "../test-utils/chooseOption.js";
import type { ControlRoomClient, CoordinationIndexFilter, CoordinationStep, CoordinationSummary, CoordinationView, Project } from "../services/contracts.js";

const at = "2026-12-26T12:00:00.000Z";
const project: Project = { id: "p1", name: "Eleazar", path: "C:/dev/eleazar", isolation: "worktree", createdAt: at, directories: [] };
const area = { id: "a1", projectId: "p1", directoryId: "base", name: "Interface", path: "apps/ui" };
const haiku = { provider: "claude", model: "haiku" } as const;
const sonnet = { provider: "claude", model: "sonnet" } as const;
const step = (id: string, title: string, extra: Partial<CoordinationStep> = {}): CoordinationStep => ({ id, title, participant: haiku, dependsOn: [], areaId: null, status: "done", reason: null,
  files: 0, conflicts: 0, permissions: [], usage: null, review: null, ...extra });
const summary = (id: string, title: string, extra: Partial<CoordinationSummary>): CoordinationSummary => ({ id, conversationId: `c-${id}`, projectId: "p1", title, status: "finished", revision: 1,
  coordinator: haiku, notice: null, createdAt: at, updatedAt: at, areas: [{ id: "a1", name: "Interface" }], plan: [], run: null, runs: 0, ...extra });
const review = { reviewer: sonnet, status: "done", error: null, verdict: "changes_requested", decision: null, state: "current" } as const;
const permission = { id: "perm", executionId: "e1", toolCallId: "t", title: "Editar index.ts", toolKind: "edit", toolName: "Edit", locations: ["index.ts"], requiresElevation: false,
  options: [{ id: "once", name: "Permitir uma vez", kind: "allow_once" }], status: "pending" as const, selectedOptionId: null, createdAt: at, resolvedAt: null };

const running = summary("k1", "Refatorar tela", { status: "running", runs: 1, run: { id: "r1", revision: 1, status: "running", startedAt: at, finishedAt: null, steps: [
  step("s1", "Editar", { status: "running", areaId: "a1", files: 1, permissions: [permission] }),
  step("s2", "Validar", { status: "pending", dependsOn: ["s1"] }),
  step("s3", "Escrever", { areaId: "a1", review: { ...review, status: "running", verdict: null, state: null } })
] } });
const draft = summary("k2", "Planejar API", { status: "draft", revision: 3, plan: [step("s1", "Contrato", { status: "planned", areaId: "a1" })] });
const finished = summary("k3", "Corrigir filtro", { runs: 2, run: { id: "r3", revision: 1, status: "partial", startedAt: at, finishedAt: at, steps: [
  step("s1", "Filtro", { areaId: "a1", files: 2, usage: { input: 1000, output: 200 }, review }),
  step("s2", "Testes", { areaId: "a1", usage: { input: 500 }, review: { ...review, state: "stale", decision: { decision: "accepted", at } } }),
  step("s3", "Resumo", { status: "blocked", reason: "Não iniciada: sem a resposta de s2." })
] } });

let active: CoordinationSummary[];
let past: CoordinationSummary[];
const index = vi.fn(async ({ state }: CoordinationIndexFilter) => ({ items: state === "active" ? active : past, more: false }));
const reads = (state: string) => index.mock.calls.filter(([filter]) => filter.state === state).length;
const clientOf = (extra: object = {}) => ({ listCoordinationIndex: index, listProjectAreas: vi.fn(async () => [area]), ...extra }) as unknown as ControlRoomClient;
const show = (client: ControlRoomClient, location = { projectId: "", areaId: "" }) => render(<OrchestrationPage client={client} projects={[project]} revision={0} location={location} />);

beforeEach(() => {
  window.location.hash = "#/orchestration";
  active = [draft, running];
  past = [finished];
  index.mockClear();
});
afterEach(() => { vi.useRealTimers(); });

it("shows progress, dependencies, plans and reviews with links to the existing screens", async () => {
  show(clientOf());
  const card = await screen.findByRole("article", { name: "Coordenação: Refatorar tela" });
  expect(within(card).getByRole("progressbar")).toHaveAttribute("value", "1");
  expect(card).toHaveTextContent("1 de 3 subtarefas concluídas");
  expect(card).toHaveTextContent("Aguarda: Editar (editando)");
  expect(within(card).getByRole("link", { name: "Abrir Interface na Central Git, subtarefa Editar" })).toHaveAttribute("href", "#/git?project=p1&area=a1");
  expect(within(card).getByRole("link", { name: "Abrir na conversa" })).toHaveAttribute("href", "#/chat/c-k1?coordination=k1");
  const plan = screen.getByRole("article", { name: "Coordenação: Planejar API" });
  expect(within(plan).getByRole("link", { name: /Revisar e aprovar a revisão 3/ })).toHaveAttribute("href", "#/chat/c-k2?coordination=k2");
  // Approving needs the scopes and consents, which only the conversation shows.
  expect(screen.queryByRole("button", { name: /aprovar/i })).toBeNull();
  const old = screen.getByRole("article", { name: "Coordenação: Corrigir filtro" });
  for (const text of ["Parecer vigente", "Parecer obsoleto.", "Diff aceito", "Ela vale somente para o diff anterior", "Não iniciada: sem a resposta de s2."]) expect(old).toHaveTextContent(text);
  expect(within(screen.getByRole("region", { name: "Pareceres sem decisão" })).getAllByRole("listitem")).toHaveLength(1);
  expect(screen.getByRole("list", { name: "Resumo da orquestração" })).toHaveTextContent("1 em andamento1 aguardando aprovação1 permissões pendentes1 pareceres sem decisão");
});

it("sums only measured usage and says what is missing", async () => {
  show(clientOf());
  const old = await screen.findByRole("article", { name: "Coordenação: Corrigir filtro" });
  expect(old).toHaveTextContent("Consumo medido: 2 de 3 subtarefas com medição");
  expect(old).toHaveTextContent(`Claude · haiku: ${(1500).toLocaleString("pt-BR")} tokens de entrada, 200 tokens de saída (1 de 2 medições)`);
  expect(old).not.toHaveTextContent("tokens no total");
  expect(screen.getByRole("article", { name: "Coordenação: Refatorar tela" })).toHaveTextContent("Consumo medido: 0 de 3");
});

it("cancels a subtask, a review or the round, and reports a failure", async () => {
  const cancelCoordination = vi.fn(async (..._input: unknown[]) => ({}));
  show(clientOf({ cancelCoordination }));
  const user = userEvent.setup();
  await user.click(await screen.findByRole("button", { name: "Cancelar subtarefa Validar" }));
  expect(await screen.findByText(/Cancelamento solicitado/)).toBeVisible();
  expect(cancelCoordination).toHaveBeenLastCalledWith("c-k1", "k1", "s2");
  await waitFor(() => expect(screen.getByRole("button", { name: "Cancelar revisão de Escrever" })).toBeEnabled());
  await user.click(screen.getByRole("button", { name: "Cancelar revisão de Escrever" }));
  await waitFor(() => expect(cancelCoordination).toHaveBeenLastCalledWith("c-k1", "k1", "s3"));
  await waitFor(() => expect(screen.getByRole("button", { name: "Cancelar coordenação" })).toBeEnabled());
  cancelCoordination.mockRejectedValueOnce(new Error("Servidor ocupado."));
  await user.click(screen.getByRole("button", { name: "Cancelar coordenação" }));
  expect(await screen.findByRole("alert")).toHaveTextContent("Servidor ocupado.");
  expect(cancelCoordination).toHaveBeenLastCalledWith("c-k1", "k1", undefined);
  expect(screen.getByRole("article", { name: "Coordenação: Refatorar tela" })).toBeInTheDocument();
});

it("answers a pending permission and moves focus to the outcome when the card leaves", async () => {
  const respondPermission = vi.fn(async (..._input: unknown[]) => { active = [draft]; });
  show(clientOf({ respondPermission }));
  await userEvent.setup().click(await screen.findByRole("button", { name: "Permitir uma vez" }));
  expect(respondPermission).toHaveBeenCalledExactlyOnceWith("e1", "perm", "once");
  await waitFor(() => expect(screen.queryByRole("group", { name: "Permissão: Editar index.ts" })).toBeNull());
  const outcome = screen.getByText("Resposta enviada ao agente.");
  await waitFor(() => expect(outcome.parentElement).toHaveFocus());
});

it("filters by project and Area through the address and never mixes readings", async () => {
  const client = clientOf();
  const view = show(client);
  await chooseOption(userEvent.setup(), "Projeto da orquestração", "Eleazar");
  expect(window.location.hash).toBe("#/orchestration?project=p1");
  view.rerender(<OrchestrationPage client={client} projects={[project]} revision={0} location={{ projectId: "p1", areaId: "" }} />);
  await waitFor(() => expect(screen.getByRole("combobox", { name: "Área da orquestração" })).toBeEnabled());
  await chooseOption(userEvent.setup(), "Área da orquestração", "Interface");
  expect(window.location.hash).toBe("#/orchestration?project=p1&area=a1");
  index.mockImplementationOnce(() => new Promise(() => undefined));
  view.rerender(<OrchestrationPage client={client} projects={[project]} revision={0} location={{ projectId: "p1", areaId: "a1" }} />);
  expect(screen.queryByRole("article")).toBeNull();
  expect(index).toHaveBeenLastCalledWith(expect.objectContaining({ state: "active", projectId: "p1", areaId: "a1" }));
});

it("polls one index for all coordinations, reads history when one ends and keeps the last reading on errors", async () => {
  vi.useFakeTimers();
  active = [running, { ...running, id: "k9", title: "Outra" }];
  show(clientOf());
  const advance = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
  await advance(0);
  expect([reads("active"), reads("history")]).toEqual([1, 1]);
  await advance(2_000);
  expect([reads("active"), reads("history")]).toEqual([2, 1]);
  active = [];
  past = [{ ...finished, id: "k1", title: "Refatorar tela" }];
  await advance(2_000);
  expect([reads("active"), reads("history")]).toEqual([3, 2]);
  // Nothing runs, so the panel slows down.
  await advance(10_000);
  expect(reads("active")).toBe(3);
  index.mockRejectedValueOnce(new Error("Sem conexão."));
  await advance(5_000);
  expect(screen.getByRole("alert")).toHaveTextContent("Sem conexão. A última leitura foi mantida");
  expect(screen.getByRole("article", { name: "Coordenação: Refatorar tela" })).toBeInTheDocument();
});

it("explains an outdated host", async () => {
  index.mockRejectedValueOnce(new Error("Rota nao encontrada."));
  show(clientOf());
  expect(await screen.findByRole("alert")).toHaveTextContent("Reinicie o Control Room");
});

it("focuses the linked coordination in the conversation once", async () => {
  window.location.hash = "#/chat/c1?coordination=k2";
  const view = (id: string): CoordinationView => ({ id, conversationId: "c1", request: `Pedido ${id}`, references: [], revision: 1, status: "finished", notice: null, createdAt: at, updatedAt: at, runs: [],
    plan: { coordinator: haiku, subtasks: [] } });
  render(<CoordinationPanel client={{ listCoordinations: async () => [view("k1"), view("k2")] } as unknown as ControlRoomClient} conversationId="c1" version={0} onError={() => {}} />);
  await waitFor(() => expect(screen.getByRole("article", { name: "Coordenação: Pedido k2" })).toHaveFocus());
});
