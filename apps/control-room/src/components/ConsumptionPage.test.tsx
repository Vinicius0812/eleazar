import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import { comparison, ConsumptionPage, consumptionHash, consumptionRoute } from "./ConsumptionPage.js";
import { centerDimensions, type CenterFigures, type CenterFilter, type ConsumptionCenter } from "../../../../src/core/consumption-center-types.js";
import type { ControlRoomClient, ProviderStatus } from "../services/contracts.js";
import { chooseOption, selectValue } from "../test-utils/chooseOption.js";

const local = (day: number, hour = 0) => new Date(2026, 11, day, hour).toISOString();
const figures = (total: number | null, extra: Partial<CenterFigures> = {}): CenterFigures => {
  const none = { total: null, reported: 0 };
  return { calls: 1, notStarted: 0, pending: 0, withoutTotal: total === null ? 1 : 0,
    tokens: { total: total === null ? none : { total, reported: 1 }, input: none, output: none, thinking: { total: 0, reported: 1 }, cacheRead: none, cacheWrite: none }, ...extra };
};
const empty = figures(null, { calls: 0, withoutTotal: 0 });
const options = Object.fromEntries(centerDimensions.map((dimension) => [dimension, { items: [], more: false }])) as unknown as ConsumptionCenter["options"];
const reading = (filter: CenterFilter): ConsumptionCenter => ({
  reading: "unified", readAt: local(30), period: filter.period ?? "7d", range: { since: local(28), until: local(30) }, previousRange: { since: local(26), until: local(28) },
  totals: figures(1_500, { calls: 3, withoutTotal: 1 }), previous: figures(1_000),
  calendar: { daily: { since: local(30), figures: empty }, weekly: { since: local(28), figures: figures(1_500) }, monthly: { since: local(1), figures: figures(null) } },
  timeline: { unit: "day", undated: 0, buckets: [
    { since: local(28), until: local(29), figures: figures(1_500), previous: figures(1_000) }, { since: local(29), until: local(30), figures: figures(null), previous: empty }
  ] },
  providers: { by: "provider", count: 1, rest: null, items: [{ key: "claude", label: null, figures: figures(1_500), previous: null }] },
  models: { by: "model", count: 1, rest: null, items: [{ key: "~", label: null, figures: figures(1_500), previous: null }] },
  group: { by: filter.groupBy ?? "projectId", count: 1, rest: null, items: [{ key: "p1", label: "Eleazar", figures: figures(1_500), previous: empty }] },
  options: { ...options, projectId: { items: [{ value: "p1", label: "Eleazar" }], more: false }, provider: { items: [{ value: "claude", label: null }], more: false } }
});
const read = vi.fn(async (filter: CenterFilter) => reading(filter));
const provider = (name: string, label: string, usage: Partial<ProviderStatus["usage"]>): ProviderStatus => ({
  provider: name, label, available: true, authenticated: true, version: "1", detail: "ok", executable: null, transport: "acp", roles: { implementer: true, reviewer: true },
  login: { command: "", hint: "" }, preferences: { enabled: true, automatic: true, executablePath: null, defaultModel: null }, verification: null, fetchedAt: local(30),
  usage: { source: "eleazar_executions", usedPercent: null, resetAt: null, windowDurationMins: null, totalTokens: 0, lifetimeTokens: null, todayTokens: null, ...usage }
} as ProviderStatus);
const page = (api: Partial<ControlRoomClient> = { getConsumptionCenter: read }, providers: ProviderStatus[] = []) =>
  <ConsumptionPage client={api as ControlRoomClient} revision={0} providers={providers} providersLoading={false} providersError="" />;

beforeEach(() => { read.mockClear(); window.location.hash = "#/consumption"; });
afterEach(() => { window.location.hash = ""; });

it("shows the totals, the comparison and what is missing without estimating", async () => {
  render(page());
  const period = await screen.findByRole("region", { name: "Últimos 7 dias" });
  expect(read).toHaveBeenCalledExactlyOnceWith({});
  expect(period).toHaveTextContent(`Mínimo de ${(1_500).toLocaleString("pt-BR")} tokens`);
  expect(period).toHaveTextContent("+500 tokens (+50%) em relação ao período anterior");
  expect(period).toHaveTextContent("Comparação parcial");
  expect(period).toHaveTextContent("Dados ausentes: 1 de 3 chamadas não têm total de tokens");
  const [day, , month] = within(screen.getByRole("region", { name: "Dia, semana e mês atuais" })).getAllByRole("listitem");
  expect(day).toHaveTextContent("Sem registros");
  expect(month).toHaveTextContent("Tokens não informados");
  const composition = within(screen.getByRole("region", { name: "Composição" })).getAllByRole("listitem");
  expect(composition[1]).toHaveTextContent("EntradaNão informado");
  expect(composition[3]).toHaveTextContent("Raciocínio0Informado por 1 de 3 chamadas");
  expect(screen.getByRole("region", { name: "Por modelo" })).toHaveTextContent("Modelo não informado");
});

it("keeps the filters in the address, groups and filters by a row", async () => {
  const user = userEvent.setup();
  render(page());
  await screen.findByRole("region", { name: "Últimos 7 dias" });
  await chooseOption(user, "Provedor do consumo", "Claude");
  await waitFor(() => expect(read).toHaveBeenLastCalledWith({ provider: "claude" }));
  await chooseOption(user, "Período do consumo", "Neste mês");
  await screen.findByRole("region", { name: "Neste mês" });
  await user.click(await screen.findByRole("button", { name: "Filtrar por Eleazar" }));
  await waitFor(() => expect(read).toHaveBeenLastCalledWith({ period: "month", provider: "claude", projectId: "p1" }));
  expect(selectValue(screen.getByRole("combobox", { name: "Projeto do consumo" }))).toBe("p1");
  await chooseOption(user, "Agrupar o consumo por", "Tarefa");
  await screen.findByRole("region", { name: "Consumo por tarefa" });
  expect(consumptionRoute(window.location.hash)).toEqual({ period: "month", provider: "claude", projectId: "p1", groupBy: "taskId" });
  await user.click(screen.getByRole("button", { name: "Limpar filtros (2)" }));
  await waitFor(() => expect(read).toHaveBeenLastCalledWith({ period: "month", groupBy: "taskId" }));
});

it("walks the chart with the keyboard and opens one interval", async () => {
  const user = userEvent.setup();
  render(page());
  const chart = await screen.findByRole("group", { name: /Tokens no total por dia/ });
  const [first, last] = within(chart).getAllByRole("button");
  expect(last).toHaveAttribute("aria-pressed", "true");
  expect(last).toHaveAccessibleName("29/12: tokens não informados. Período anterior: sem registros");
  last!.focus();
  await user.keyboard("{ArrowLeft}");
  expect(first).toHaveFocus();
  expect(first).toHaveAttribute("tabindex", "0");
  await user.click(screen.getByRole("checkbox", { name: "Comparar com o período anterior" }));
  expect(first).toHaveAccessibleName(`28/12: ${(1_500).toLocaleString("pt-BR")} tokens`);
  await user.click(screen.getByRole("button", { name: "Ver só este intervalo" }));
  await waitFor(() => expect(read).toHaveBeenLastCalledWith({ period: "custom", from: "2026-12-28", to: "2026-12-28" }));
});

it("checks the custom dates before reading", async () => {
  window.location.hash = consumptionHash({ period: "custom", from: "2026-12-01", to: "2026-12-05" });
  const user = userEvent.setup();
  render(page());
  const end = await screen.findByLabelText("Até");
  await user.clear(end);
  await user.type(end, "2026-11-01");
  await user.click(screen.getByRole("button", { name: "Aplicar período" }));
  expect(screen.getByRole("alert")).toHaveTextContent("início antes do fim");
  expect(read).toHaveBeenCalledTimes(1);
  await user.clear(end);
  await user.type(end, "2026-12-10");
  await user.click(screen.getByRole("button", { name: "Aplicar período" }));
  await waitFor(() => expect(read).toHaveBeenLastCalledWith({ period: "custom", from: "2026-12-01", to: "2026-12-10" }));
});

it("shows the quota of the account apart, even when the consumption cannot be read", async () => {
  const fails = vi.fn(async () => { throw new Error("Rota não encontrada."); });
  render(page({ getConsumptionCenter: fails }, [
    provider("codex", "Codex", { source: "codex_account", usedPercent: 40, resetAt: "2100-01-01T00:00:00.000Z" }),
    provider("claude", "Claude", { usedPercent: 90, quota: { usedPercent: 90, source: "budget", dailyTokenBudget: 10, todayTokens: 9, state: "low" } })
  ]));
  expect(await screen.findByRole("alert")).toHaveTextContent("Reinicie o Control Room");
  const [codex, claude] = within(screen.getByRole("region", { name: "Cotas das contas" })).getAllByRole("listitem");
  expect(codex).toHaveTextContent("40% usada, 60% disponível");
  expect(codex).toHaveTextContent("Renova em");
  expect(claude).toHaveTextContent("Cota não informada pelo provedor.");
  expect(within(claude!).queryByRole("progressbar")).not.toBeInTheDocument();
});

it("exports what the filters select and shows a failure", async () => {
  window.location.hash = consumptionHash({ period: "month", provider: "claude", groupBy: "taskId" });
  const save = vi.fn(async (_filter: CenterFilter, _format: "csv" | "json") => new Blob(["x"]));
  // jsdom has neither. They stay for the rest of the file, because the address is only released a second later.
  URL.createObjectURL = () => "blob:consumo";
  URL.revokeObjectURL = () => undefined;
  const names: string[] = [];
  vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(function (this: HTMLAnchorElement) { names.push(this.download); });
  const user = userEvent.setup();
  render(page({ getConsumptionCenter: read, exportConsumption: save }));
  await user.click(await screen.findByRole("button", { name: "Exportar CSV" }));
  await waitFor(() => expect(names).toHaveLength(1));
  expect(names[0]).toMatch(/^eleazar-consumo-\d{4}-\d{2}-\d{2}\.csv$/);
  expect(save).toHaveBeenCalledExactlyOnceWith({ period: "month", provider: "claude", groupBy: "taskId" }, "csv");
  save.mockRejectedValueOnce(new Error("Rota nao encontrada."));
  await user.click(screen.getByRole("button", { name: "Exportar JSON" }));
  expect(await screen.findByRole("alert")).toHaveTextContent("Reinicie o Control Room");
  expect(names).toHaveLength(1);
});

it("explains the original reading and an older host", async () => {
  const view = render(page({ getConsumptionCenter: async (filter) => ({ ...reading(filter), reading: "legacy" }) }));
  expect(await screen.findByRole("note")).toHaveTextContent("Leitura original.");
  view.unmount();
  render(page({}));
  expect(screen.getByText("A Central de Consumo não está disponível neste servidor.")).toBeInTheDocument();
});

it("compares only known totals and reads the address safely", () => {
  expect(comparison(figures(5), null)).toMatch(/não tem período anterior/);
  expect(comparison(figures(5), empty)).toMatch(/Sem registros no período anterior/);
  expect(comparison(figures(5), figures(null))).toMatch(/Comparação indisponível/);
  expect(comparison(figures(5), figures(0))).toMatch(/^\+5 tokens em relação/);
  expect(comparison(figures(5), figures(10))).toMatch(/^-5 tokens \(-50%\)/);
  expect(consumptionRoute("#/consumption?period=ontem&groupBy=x&model=a%26b&outro=1")).toEqual({ model: "a&b" });
  expect(consumptionRoute("#/consumption?period=custom&from=2026-12-01")).toEqual({});
});
