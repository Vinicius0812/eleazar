import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { expect, it, vi } from "vitest";

import { decimal, InsightsPanel, money } from "./ConsumptionInsights.js";
import type { BudgetOutlook, ConsumptionInsights, CostFigures, CostGrouping } from "../../../../src/core/consumption-insights-types.js";
import type { ControlRoomClient } from "../services/contracts.js";
import { chooseOption } from "../test-utils/chooseOption.js";

const missing = { no_model: 0, undated: 0, no_price: 0, no_breakdown: 0, composition: 0 };
const costs: CostFigures = { calls: 4, priced: 3, missing: { ...missing, no_price: 1 }, amounts: [
  { billing: "subscription", currency: "USD", amount: 2, calls: 2, partial: 0 }, { billing: "api", currency: "BRL", amount: 3, calls: 1, partial: 1 }
] };
const none: CostFigures = { calls: 0, priced: 0, missing, amounts: [] };
const grouping = (by: CostGrouping["by"], key: string): CostGrouping => ({ by, count: 1, rest: null, items: [{ key, label: `Nome ${key}`, costs }] });
const budget = (extra: Partial<BudgetOutlook>): BudgetOutlook => ({ scope: "global", target: null, period: "weekly", limit: 100, source: "rule", used: 75, withoutTotal: 0, percent: 75, state: "warning",
  since: "2026-12-28T00:00:00.000Z", renewsAt: "2027-01-04T00:00:00.000Z", label: null, projection: { state: "insufficient", calls: 2, slots: 1 }, ...extra });
const insights: ConsumptionInsights = {
  costs: { total: costs, providers: grouping("provider", "codex"), projects: grouping("projectId", "p1"), tasks: grouping("taskId", "t1") },
  unpriced: { count: 1, items: [{ provider: "codex", model: "m2", channel: "agent", calls: 1 }] },
  prices: [{ id: 1, provider: "codex", model: "m1", channel: "agent", billing: "subscription", currency: "USD", rates: { input: 1, output: 2, cacheRead: null, cacheWrite: null }, effectiveFrom: "2026-12-01T12:00:00.000Z", recordedAt: "2026-12-01T12:00:00.000Z" }],
  charges: { items: [{ id: 9, provider: "codex", billing: "credits", amount: 7.5, currency: "BRL", chargedOn: "2026-12-05", recordedAt: "2026-12-05T12:00:00.000Z" }], totals: [{ billing: "credits", currency: "BRL", amount: 7.5 }] },
  efficiency: { tasks: { total: 2, completed: 1 }, tokensPerCompletedTask: { value: 400, tasks: 1 }, costPerCompletedTask: [], success: { rate: 0.75, completed: 3, failed: 1, cancelled: 1, interrupted: 0 },
    duration: { averageMs: 65_000, measured: 1, completed: 3 }, rework: { tasks: 2, repeated: 1, extraExecutions: 1, extraTokens: null, extraWithoutTotal: 1 }, cache: { rate: null, read: 0, base: 0, calls: 0 },
    waste: { calls: 1, tokens: null, withoutTotal: 1, share: null, costs: none } },
  budgets: { stage: "budget", alerts: [70, 85], blockPercent: 90, items: [budget({}),
    budget({ scope: "project", target: "p1", label: "Eleazar", projection: { state: "estimate", calls: 9, slots: 3, tokensPerDay: 25, reachesAt: "2027-01-01T12:00:00.000Z", minimum: true } })],
    events: [{ id: 1, kind: "refused", scope: "project", target: "p1", label: "Eleazar", period: "weekly", source: "rule", limit: 100, threshold: 90, used: 95, withoutTotal: 0, enforced: true, since: "2026-12-21T00:00:00.000Z", at: "2026-12-22T12:00:00.000Z" }] },
  highProjects: [{ key: "p1", label: "Eleazar", tokens: 90, share: 90, calls: 5, withoutTotal: 0, budgeted: false }],
  recommendations: [{ code: "budget_near", count: 1 }, { code: "project_without_budget", key: "p1", label: "Eleazar", percent: 90 }]
};
const save = vi.fn(async () => ({}));
const panel = (extra: Partial<ConsumptionInsights> = {}, client: Partial<ControlRoomClient> = {}, onSaved = vi.fn()) => <InsightsPanel insights={{ ...insights, ...extra }} client={client as ControlRoomClient}
  providers={[{ value: "codex", label: "Codex" }]} keyLabel={(_, key, label) => label ?? key} onSaved={onSaved} />;
const plain = (text: string) => text.replace(/\s/g, " ");
const textOf = (name: string) => plain(screen.getByRole("region", { name }).textContent ?? "");

it("separates estimates by billing and currency from the real charges", () => {
  render(panel());
  const text = textOf("Custos");
  expect(text).toContain(plain(`Assinatura · USD${money(2, "USD")}`));
  expect(text).toContain("a assinatura não cobra por token");
  expect(text).toContain(plain(`API · BRLMínimo de ${money(3, "BRL")}`));
  expect(text).toContain("3 de 4 chamadas têm custo estimado. Fora do cálculo: 1 sem preço em vigor.");
  expect(text).toContain(plain(`Créditos adicionais · BRL${money(7.5, "BRL")}Informado por você`));
  // Read only on a host without the new routes.
  expect(screen.queryByText("Informar preço de um modelo")).not.toBeInTheDocument();
});

it("shows the base of every indicator and what has none", () => {
  render(panel());
  const text = textOf("Eficiência");
  expect(text).toContain("Tokens por tarefa concluída4001 de 1 tarefa concluída com todos os totais");
  expect(text).toContain("Custo por tarefa concluídaSem base para calcular");
  expect(text).toContain("Taxa de sucesso75%3 concluídas e 1 com falha");
  expect(text).toContain("Tempo médio por chamada1 min 5 s");
  expect(text).toContain("Aproveitamento do cacheSem base para calcular");
  expect(text).toContain("Tokens em falhasNão informado");
});

it("labels the projection as an estimate and explains a short sample", async () => {
  const user = userEvent.setup();
  render(panel());
  const section = screen.getByRole("region", { name: "Orçamentos e previsões" });
  expect(within(section).getAllByRole("progressbar")).toHaveLength(2);
  expect(section).toHaveTextContent("amostra insuficiente, com 2 chamadas medidas em 1 dia. São necessárias 5 chamadas em 3 dias diferentes");
  expect(section).toHaveTextContent("Estimativa: no ritmo atual, chega ao bloqueio em");
  expect(within(section).getByRole("region", { name: "Histórico de alertas e bloqueios" })).toHaveTextContent("Envio recusado (90%)");
  expect(textOf("Recomendações")).toContain("Eleazar concentra 90% dos tokens");
  const before = window.location.hash;
  await user.click(screen.getByRole("link", { name: "Ver orçamentos" }));
  expect(screen.getByRole("heading", { name: "Orçamentos e previsões" })).toHaveFocus();
  expect(window.location.hash).toBe(before);
});

it("fills the price of a used model and asks how it is billed", async () => {
  const user = userEvent.setup();
  const onSaved = vi.fn();
  save.mockClear();
  render(panel({}, { saveConsumptionPrice: save }, onSaved));
  await user.click(screen.getByRole("button", { name: /^Preencher preço de m2/ }));
  const form = screen.getByRole("textbox", { name: "Modelo" }).closest("form")!;
  expect(screen.getByRole("textbox", { name: "Modelo" })).toHaveValue("m2");
  await user.click(within(form).getByRole("button", { name: "Salvar preço" }));
  expect(within(form).getByRole("alert")).toHaveTextContent("forma de cobrança");
  await chooseOption(user, "Forma de cobrança do preço", "Assinatura");
  await user.type(within(form).getByRole("textbox", { name: "Moeda" }), "usd");
  await user.type(within(form).getByRole("textbox", { name: "Entrada" }), "1,25");
  await user.type(within(form).getByRole("textbox", { name: "Saída" }), "10");
  await user.click(within(form).getByRole("button", { name: "Salvar preço" }));
  await waitFor(() => expect(onSaved).toHaveBeenCalledOnce());
  expect(save).toHaveBeenCalledExactlyOnceWith({ provider: "codex", model: "m2", channel: "agent", billing: "subscription", currency: "USD",
    rates: { input: 1.25, output: 10, cacheRead: null, cacheWrite: null }, effectiveFrom: null });
});

it("removes a real charge and keeps the error visible", async () => {
  const user = userEvent.setup();
  const remove = vi.fn(async () => { throw new Error("Cobrança não encontrada."); });
  render(panel({}, { removeConsumptionCharge: remove }));
  await user.click(screen.getByRole("button", { name: /^Remover cobrança de/ }));
  expect(remove).toHaveBeenCalledWith(9);
  expect(await screen.findByRole("alert")).toHaveTextContent("Cobrança não encontrada.");
});

it("never reads an invalid text as a number", () => {
  expect(["", "1,5", "2.5", "1.000,00", "-1", "abc"].map(decimal)).toEqual([null, 1.5, 2.5, undefined, undefined, undefined]);
});
