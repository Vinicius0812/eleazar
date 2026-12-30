import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, expect, it, vi } from "vitest";

import { OrchestrationPage, orchestrationHash, orchestrationRoute } from "./OrchestrationPage.js";
import { chooseOption } from "../test-utils/chooseOption.js";
import { defaultRoutingSettings } from "../../../../src/core/routing-intelligence-types.js";
import type { ControlRoomClient, FeedbackRating, Project, RoutingEstimate, RoutingFilter, RoutingParticipant, RoutingRecord, RoutingSettings, RoutingSettingsView, RoutingSimulation, RoutingSimulationInput } from "../services/contracts.js";

const at = "2026-12-26T12:00:00.000Z";
const project: Project = { id: "p1", name: "Eleazar", path: "C:/dev/eleazar", isolation: "worktree", createdAt: at, directories: [] };
const participant = (model: string, extra: Partial<RoutingParticipant> = {}): RoutingParticipant => ({
  provider: "claude", model, status: "compared", note: null, score: 82.5, affinity: 90, samples: 3, quotaPercent: null, executionIds: [`${model}-1`],
  indicators: { success: { value: 1, samples: 3, score: 80 }, quality: { value: null, samples: 0, score: 50 }, usage: { value: 1_500, samples: 3, score: 100 },
    duration: { value: 65_000, samples: 3, score: 100 }, availability: { value: 1, samples: 1, score: 100 },
    cost: { value: 0.0125, samples: 3, score: 100, contribution: 12.5, unit: { currency: "USD", billing: "subscription" } }, reset: { value: 7_200_000, samples: 1, score: 90 },
    affinity: { value: 90, samples: 1, score: 90 }, rework: { value: 0, samples: 3, score: 80 } }, ...extra });
const record: RoutingRecord = { version: 2, mode: "history", kind: "implementation", settings: defaultRoutingSettings, source: "default", since: at,
  weights: { success: 29.41, quality: 0, usage: 11.76, duration: 11.76, availability: 11.76, cost: 11.76, reset: 5.88, affinity: 5.88, rework: 11.76 },
  ignored: [{ criterion: "quality", reason: "no_data" }], selected: { provider: "claude", model: "haiku" }, reason: "Vantagem em consumo.",
  participants: [participant("haiku"), participant("sonnet", { status: "insufficient", score: null, samples: 1, note: "Amostra insuficiente: 1 de 3." })] };

const ranking = vi.fn(async (_filter: RoutingFilter): Promise<RoutingRecord & { estimate?: RoutingEstimate }> => record);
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
  expect(winner).toHaveTextContent("USD 0,0125, equivalente da assinatura (3)");
  expect(winner).toHaveTextContent("+12,5 na nota");
  expect(winner).toHaveTextContent("Em 2 h");
  expect(winner).toHaveTextContent("cota desconhecida");
  expect(within(current).getByText(/Fora da conta: qualidade \(sem dados\)/)).toBeInTheDocument();
  expect(within(current).getByText(/Algoritmo versão 2/)).toBeInTheDocument();
  expect(within(current).getByRole("link", { name: "Abrir execução 1 de Claude · haiku", hidden: true })).toHaveAttribute("href", "#/executions/haiku-1");
});

it("shows the estimate with the alternative, and says when a figure is unavailable", async () => {
  const none = { samples: 1, needed: 3, range: null };
  ranking.mockResolvedValueOnce({ ...record, estimate: { suspended: null,
    recommended: { provider: "claude", model: "haiku", reasons: ["Melhor nota."], tokens: { samples: 8, needed: 3, range: { low: 1_200, typical: 2_000, high: 2_800, confidence: "medium" } },
      duration: { samples: 8, needed: 3, range: { low: 60_000, typical: 65_000, high: 120_000, confidence: "medium" } } },
    alternative: { provider: "codex", model: null, reasons: ["Próximo provedor apto."], tokens: none, duration: none },
    quotas: [{ provider: "codex", usedPercent: 40, source: "account", resetAt: at, windows: [{ name: "conta, janela principal", usedPercent: 40, resetAt: at, durationMinutes: 300 }], blocked: null }] } });
  render(page("p1"));
  const estimate = await screen.findByRole("region", { name: "Estimativa antes de executar" });
  const [recommended, alternative] = within(estimate).getAllByRole("listitem");
  expect(recommended).toHaveTextContent("Claude · haiku");
  expect(recommended).toHaveTextContent("Tokens: 1.200 a 2.800 tokens, em geral 2.000. Confiança média, com 8 execuções comparáveis.");
  expect(recommended).toHaveTextContent("Duração: 1 min a 2 min, em geral 1 min 5 s.");
  expect(alternative).toHaveTextContent("Codex · modelo padrão");
  expect(alternative).toHaveTextContent("Tokens: indisponível. Há 1 de 3 execuções comparáveis necessárias.");
  expect(estimate).toHaveTextContent("40% do limite da conta, renovação prevista para");
});

it("explains why Automático is suspended", async () => {
  ranking.mockResolvedValueOnce({ ...record, mode: "fallback", selected: null, estimate: { suspended: "Automático suspenso: cota esgotada.", recommended: null, alternative: null,
    quotas: [{ provider: "codex", usedPercent: null, source: null, resetAt: null, windows: [], blocked: "Renovação não confirmada." }] } });
  render(page("p1"));
  const estimate = await screen.findByRole("region", { name: "Estimativa antes de executar" });
  expect(within(estimate).getByRole("alert")).toHaveTextContent("Automático suspenso: cota esgotada.");
  expect(estimate).toHaveTextContent("cota desconhecida. Renovação não confirmada.");
  expect(within(estimate).queryByText("Recomendado")).not.toBeInTheDocument();
});

it("explains who took over, why the others were left out and when nobody could", async () => {
  const step = { at, stage: "queue" as const, from: { provider: "claude", model: "haiku" }, to: { provider: "codex", model: null }, reason: "Claude: cota esgotada.", choice: "Vale a afinidade: Codex.",
    skipped: [{ provider: "antigravity", reason: "autenticação não confirmada." }] };
  const candidates = [{ provider: "claude", affinity: 90, blocked: null, usedPercent: 40, reserved: 1, limit: 2 }, { provider: "codex", affinity: 80, blocked: null, usedPercent: null, reserved: 0, limit: 2 },
    { provider: "antigravity", affinity: -900, blocked: "Autenticação não confirmada.", usedPercent: null, reserved: 0, limit: 2 }];
  const { items } = await decisions({ kind: "implementation" });
  decisions.mockResolvedValueOnce({ items: [{ ...items[0]!, record: { ...record, candidates, fallbacks: [step, { ...step, stage: "start", from: step.to, to: null, reason: "Falha ao abrir.", choice: "Nenhum outro provedor está apto agora.", skipped: [] }] } as RoutingRecord }] });
  render(page("p1"));
  const history = await screen.findByRole("region", { name: "Histórico de escolhas" });
  expect(await within(history).findByText("Codex · modelo padrão · Escolha pelo histórico · 1 troca automática")).toBeInTheDocument();
  await userEvent.setup().click(within(history).getByText("Por que este agente?"));
  const trail = within(history).getByRole("region", { name: "Trocas automáticas" });
  expect(trail).toHaveTextContent("Claude · haiku → Codex · modelo padrão");
  expect(trail).toHaveTextContent("Motivo: Claude: cota esgotada.");
  expect(trail).toHaveTextContent("Antigravity descartado: autenticação não confirmada.");
  expect(trail).toHaveTextContent("Codex · modelo padrão → nenhuma alternativa");
  const considered = within(history).getByRole("region", { name: "Provedores considerados" });
  expect(considered).toHaveTextContent("Codex (escolhido): Afinidade 80, cota desconhecida, 0 de 2 vagas ocupadas.");
  expect(considered).toHaveTextContent("Claude (alternativa): Afinidade 90, cota em 40%");
  expect(considered).toHaveTextContent("Antigravity (descartado): Autenticação não confirmada.");
});

it("simulates weights, unavailability and quotas without saving anything", async () => {
  const user = userEvent.setup();
  const estimate: RoutingEstimate = { suspended: null, recommended: null, alternative: null, quotas: [] };
  const candidates = ["claude", "codex"].map((provider) => ({ provider, affinity: 80, blocked: null, usedPercent: null, reserved: 0, limit: 2 }));
  const baseline = { ...record, candidates, estimate };
  const place = { position: 1, score: 82.5, status: "compared" as const, note: null };
  const simulate = vi.fn(async (_filter: RoutingFilter, input: RoutingSimulationInput): Promise<RoutingSimulation> => input.providers.length
    ? { kind: "review", baseline, simulated: { ...baseline, source: "simulated", selected: { provider: "codex", model: "mini" } }, comparison: [
      { provider: "codex", model: "mini", before: { ...place, position: 2, score: 60 }, after: place, changes: [{ criterion: "cost", points: 22.5 }] },
      { provider: "claude", model: "haiku", before: place, after: { position: null, score: null, status: "ineligible", note: "Claude: indisponível nesta simulação." }, changes: [] }] }
    : { kind: "implementation", baseline, simulated: baseline, comparison: [] });
  render(page("p1", { ...client, simulateRouting: simulate } as unknown as ControlRoomClient));
  const section = await screen.findByRole("region", { name: "Simulador" });
  expect(simulate).not.toHaveBeenCalled();
  await user.click(within(section).getByRole("button", { name: "Abrir simulador" }));
  expect(await within(section).findByText("A escolha continua: Claude · haiku.")).toBeInTheDocument();
  expect(simulate).toHaveBeenLastCalledWith({ projectId: "p1", kind: "implementation" }, { prompt: "", settings: null, providers: [] });

  await user.type(within(section).getByLabelText("Tarefa hipotética"), "Revisar");
  await chooseOption(user, "Estratégia simulada", "Personalizada");
  const weight = within(section).getByLabelText("Peso simulado: custo");
  await user.clear(weight);
  await user.type(weight, "90");
  await user.click(within(section).getByLabelText("Claude indisponível"));
  await user.type(within(section).getByLabelText("Cota usada de Codex, em %"), "70");
  await user.type(within(section).getByLabelText("Renovação de Codex, em horas"), "2");
  await user.type(within(section).getByLabelText("Execuções em andamento de Codex"), "1");
  expect(within(section).getByText(/ainda não considera as últimas mudanças/)).toBeInTheDocument();
  await user.click(within(section).getByRole("button", { name: "Simular" }));

  expect(await within(section).findByText("A escolha mudaria de Claude · haiku para Codex · mini.")).toBeInTheDocument();
  expect(simulate).toHaveBeenLastCalledWith({ projectId: "p1", kind: "implementation" }, { prompt: "Revisar",
    settings: { ...defaultRoutingSettings, strategy: "custom", weights: { ...defaultRoutingSettings.weights, cost: 90 } },
    providers: [{ provider: "claude", unavailable: true, quota: null, reserved: null }, { provider: "codex", unavailable: false, quota: { usedPercent: 70, resetMinutes: 120 }, reserved: 1 }] });
  const [, first, second] = within(within(section).getByRole("region", { name: "Comparativo da simulação" })).getAllByRole("row");
  expect(first).toHaveTextContent("Codex · mini2º, 60Comparado1º, 82,5ComparadoCusto +22,5");
  expect(second).toHaveTextContent("Claude: indisponível nesta simulação.");
  expect(within(section).queryByText(/ainda não considera/)).not.toBeInTheDocument();
  expect(save).not.toHaveBeenCalled();

  await user.click(within(section).getByRole("button", { name: "Limpar hipótese" }));
  expect(await within(section).findByText("A escolha continua: Claude · haiku.")).toBeInTheDocument();
  expect(simulate).toHaveBeenLastCalledWith({ projectId: "p1", kind: "implementation" }, { prompt: "", settings: null, providers: [] });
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
  await screen.findByRole("button", { name: "Salvar configuração" });
  expect(screen.queryByLabelText("Peso: custo")).not.toBeInTheDocument();
  await chooseOption(user, "Estratégia de roteamento", "Personalizada");
  const weight = screen.getByLabelText("Peso: custo");
  await user.clear(weight);
  await user.type(weight, "35");
  await user.click(screen.getByRole("button", { name: "Salvar configuração" }));
  await waitFor(() => expect(save).toHaveBeenCalledWith({ ...defaultRoutingSettings, strategy: "custom", weights: { ...defaultRoutingSettings.weights, cost: 35 } }, "p1"));
  await user.click(await screen.findByRole("button", { name: "Herdar do global" }));
  await waitFor(() => expect(save).toHaveBeenLastCalledWith(null, "p1"));
});

it("saves a strategy only for the chosen purpose", async () => {
  const user = userEvent.setup();
  render(page("p1"));
  await screen.findByRole("button", { name: "Salvar configuração" });
  await chooseOption(user, "Alcance da configuração", "Somente implementação");
  await waitFor(() => expect(client.getRoutingSettings).toHaveBeenCalledWith("p1", "implementation"));
  await screen.findByRole("button", { name: "Salvar configuração" });
  await chooseOption(user, "Estratégia de roteamento", "Preservação de cotas");
  await user.click(screen.getByRole("button", { name: "Salvar configuração" }));
  await waitFor(() => expect(save).toHaveBeenCalledWith({ ...defaultRoutingSettings, strategy: "quota" }, "p1", "implementation"));
});

it("shows a choice recorded by the first version with its own criteria", async () => {
  const only = <T extends object>(value: T) => Object.fromEntries(Object.entries(value).filter(([name]) => ["success", "quality", "usage", "duration", "availability"].includes(name))) as T;
  const { ignored: _ignored, ...first } = record;
  ranking.mockResolvedValueOnce({ ...first, version: 1, weights: only(record.weights), participants: record.participants.map((item) => ({ ...item, indicators: only(item.indicators) })) });
  render(page("p1"));
  const current = await screen.findByRole("region", { name: "Comparação atual" });
  expect(await within(current).findByText(/Algoritmo versão 1/)).toBeInTheDocument();
  expect(within(current).getByRole("columnheader", { name: /Disponibilidade/ })).toBeInTheDocument();
  expect(within(current).queryByRole("columnheader", { name: /Custo/ })).not.toBeInTheDocument();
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
