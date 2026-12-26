import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, expect, it, vi } from "vitest";

import { OrchestrationPage, orchestrationHash, orchestrationRoute } from "./OrchestrationPage.js";
import { chooseOption } from "../test-utils/chooseOption.js";
import { defaultRoutingSettings } from "../../../../src/core/routing-intelligence-types.js";
import type { ControlRoomClient, FeedbackRating, Project, RoutingFilter, RoutingParticipant, RoutingRecord, RoutingSettings, RoutingSettingsView } from "../services/contracts.js";

const at = "2026-12-26T12:00:00.000Z";
const project: Project = { id: "p1", name: "Eleazar", path: "C:/dev/eleazar", isolation: "worktree", createdAt: at, directories: [] };
const participant = (model: string, extra: Partial<RoutingParticipant> = {}): RoutingParticipant => ({
  provider: "claude", model, status: "compared", note: null, score: 82.5, affinity: 90, samples: 3, quotaPercent: null, executionIds: [`${model}-1`],
  indicators: { success: { value: 1, samples: 3, score: 80 }, quality: { value: null, samples: 0, score: 50 }, usage: { value: 1_500, samples: 3, score: 100 },
    duration: { value: 65_000, samples: 3, score: 100 }, availability: { value: 1, samples: 1, score: 100 } }, ...extra });
const record: RoutingRecord = { version: 1, mode: "history", kind: "implementation", settings: defaultRoutingSettings, source: "default", since: at,
  weights: { success: 40, quality: 0, usage: 26.67, duration: 20, availability: 13.33 }, selected: { provider: "claude", model: "haiku" }, reason: "Vantagem em consumo.",
  participants: [participant("haiku"), participant("sonnet", { status: "insufficient", score: null, samples: 1, note: "Amostra insuficiente: 1 de 3." })] };

const ranking = vi.fn(async (_filter: RoutingFilter) => record);
const decisions = vi.fn(async (_filter: RoutingFilter) => ({ items: [{ id: "d1", executionId: "e1", taskId: "t1", taskTitle: "Criar painel", projectId: "p1", areaId: null, createdAt: at,
  executionStatus: "completed" as const, feedback: null, record }] }));
const initial: RoutingSettingsView = { global: null, project: null, effective: defaultRoutingSettings, source: "default" };
const save = vi.fn(async (settings: RoutingSettings | null, _projectId?: string): Promise<RoutingSettingsView> =>
  settings ? { global: null, project: settings, effective: settings, source: "project" } : initial);
const rate = vi.fn(async (_id: string, rating: FeedbackRating | null) => ({ feedback: rating && { rating, updatedAt: at } }));
const client = { getRoutingRanking: ranking, listRoutingDecisions: decisions, getRoutingSettings: vi.fn(async () => initial), saveRoutingSettings: save, rateExecution: rate,
  listProjectAreas: vi.fn(async () => []) } as unknown as ControlRoomClient;
const page = (projectId: string, api = client) => <OrchestrationPage client={api} projects={[project]} revision={0} location={{ projectId, areaId: "", view: "routing" }} />;

beforeEach(() => { for (const mock of [ranking, decisions, save, rate]) mock.mockClear(); });

it("shows the comparison with its reason, indicators and evidence", async () => {
  render(page("p1"));
  const current = await screen.findByRole("region", { name: "Comparação atual" });
  expect(await within(current).findByText("Vantagem em consumo.")).toBeInTheDocument();
  expect(ranking).toHaveBeenCalledWith({ projectId: "p1", kind: "implementation" });
  const [, winner, other] = within(current).getAllByRole("row");
  expect(winner).toHaveTextContent("Claude · haiku");
  expect(winner).toHaveTextContent((82.5).toLocaleString("pt-BR"));
  expect(winner).toHaveTextContent("Sem dado");
  expect(winner).toHaveTextContent("1 min 5 s (3)");
  expect(other).toHaveTextContent("Amostra insuficiente: 1 de 3.");
  expect(other).toHaveTextContent("Sem nota");
  expect(within(current).getByText(/Algoritmo versão 1/)).toBeInTheDocument();
  expect(within(current).getByRole("link", { name: "Abrir execução 1 de Claude · haiku", hidden: true })).toHaveAttribute("href", "#/executions/haiku-1");
});

it("rates an audited choice and reads the ranking again", async () => {
  const user = userEvent.setup();
  render(page("p1"));
  expect(await screen.findByRole("link", { name: "Abrir rodada de Criar painel" })).toHaveAttribute("href", "#/executions/e1");
  await waitFor(() => expect(ranking).toHaveBeenCalledTimes(1));
  await chooseOption(user, "Avaliação de Criar painel", "Precisou de retrabalho");
  expect(rate).toHaveBeenCalledExactlyOnceWith("e1", "rework");
  expect(await screen.findByText("Avaliação salva.")).toBeInTheDocument();
  await waitFor(() => expect(ranking).toHaveBeenCalledTimes(2));
});

it("saves the project settings and lets it inherit again", async () => {
  const user = userEvent.setup();
  render(page("p1"));
  await chooseOption(user, "Estratégia de roteamento", "Econômica");
  const weight = screen.getByLabelText("Peso: consumo");
  await user.clear(weight);
  await user.type(weight, "35");
  await user.click(screen.getByRole("button", { name: "Salvar configuração" }));
  await waitFor(() => expect(save).toHaveBeenCalledWith({ ...defaultRoutingSettings, strategy: "economy", weights: { ...defaultRoutingSettings.weights, usage: 35 } }, "p1"));
  await user.click(await screen.findByRole("button", { name: "Herdar do global" }));
  await waitFor(() => expect(save).toHaveBeenLastCalledWith(null, "p1"));
});

it("asks for a project before comparing and explains an older host", async () => {
  const view = render(page(""));
  expect(await screen.findByText(/Selecione um projeto/)).toBeInTheDocument();
  await waitFor(() => expect(decisions).toHaveBeenCalledWith({ kind: "implementation", limit: 20 }));
  expect(ranking).not.toHaveBeenCalled();
  view.rerender(page("", { listProjectAreas: vi.fn(async () => []) } as unknown as ControlRoomClient));
  expect(screen.getByText("A inteligência de roteamento não está disponível neste servidor.")).toBeInTheDocument();
  expect(orchestrationRoute(orchestrationHash("p1", "", "routing"))).toEqual({ projectId: "p1", areaId: "", view: "routing" });
});
