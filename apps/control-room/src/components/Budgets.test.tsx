import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { expect, it, vi } from "vitest";

import { BudgetAlerts } from "./Budgets.js";
import { OrchestrationPage, orchestrationHash, orchestrationRoute } from "./OrchestrationPage.js";
import { chooseOption } from "../test-utils/chooseOption.js";
import type { BudgetSettings, BudgetStatus, ConsumptionView, ControlRoomClient, Project } from "../services/contracts.js";

const at = "2026-12-29T03:00:00.000Z";
const project: Project = { id: "p1", name: "Eleazar", path: "C:/dev/eleazar", isolation: "worktree", createdAt: at, directories: [] };
const status = (extra: Partial<BudgetStatus> = {}): BudgetStatus => ({ scope: "global", target: null, period: "daily", limit: 1_000, source: "rule", used: 900, withoutTotal: 0, percent: 90,
  state: "blocked", since: at, renewsAt: "2026-12-30T03:00:00.000Z", ...extra });
const view = (extra: Partial<ConsumptionView> = {}): ConsumptionView => ({ stage: "budget", changedAt: at, budgets: [status()],
  budget: { alerts: [70, 85], blockPercent: 90, rules: [{ scope: "global", target: null, period: "daily", limit: 1_000 }] }, ...extra });
function fakeClient(current: ConsumptionView) {
  const saveBudgets = vi.fn(async (budget: BudgetSettings): Promise<ConsumptionView> => ({ ...current, budget, budgets: [] }));
  const client = { getConsumption: vi.fn(async () => current), saveBudgets, listAutomations: vi.fn(async () => [{ id: "a1", name: "Análise diária" }]),
    getProviderStatuses: vi.fn(async () => [{ provider: "codex", label: "Codex" }]), listProjectAreas: vi.fn(async () => []) } as unknown as ControlRoomClient;
  return { client, saveBudgets };
}
const show = (client: ControlRoomClient) => render(<OrchestrationPage client={client} projects={[project]} revision={0} location={{ projectId: "", areaId: "", view: "budgets" }} />);

it("separates estimates in flight from measured consumption and flags missing estimates", async () => {
  const { client } = fakeClient(view({ budgets: [
    status({ pending: { calls: 2, estimatedTokens: 42, withoutEstimate: 0 } }),
    status({ scope: "project", target: "p1", pending: { calls: 1, estimatedTokens: null, withoutEstimate: 1 } })
  ] }));
  show(client);
  expect(await screen.findByText(/Reservas em andamento: 2.*42 tokens estimados/)).toBeInTheDocument();
  expect(screen.getByText(/Sem estimativa suficiente/)).not.toHaveTextContent("0 tokens estimados");
});

it("shows the state of each budget, that the chat is included and what has no known total", async () => {
  const { client } = fakeClient(view({ budgets: [status(), status({ scope: "project", target: "p1", state: "ok", used: 0, percent: 0, withoutTotal: 2 }),
    status({ scope: "provider", target: "codex", source: "card", state: "warning", used: 700, percent: 70 })] }));
  show(client);
  expect(await screen.findByText("Orçamentos unificados ativos.")).toBeInTheDocument();
  expect(screen.getByRole("note")).toHaveTextContent("O consumo do chat agora conta para os limites");
  const [global, own, card] = within(screen.getByRole("region", { name: "Orçamentos locais" })).getAllByRole("listitem");
  expect(global).toHaveTextContent("Orçamento diário globalBloqueado");
  expect(global).toHaveTextContent("90% · 900 de 1.000 tokens");
  expect(own).toHaveTextContent("Orçamento diário do projeto: Eleazar");
  expect(own).toHaveTextContent("Valor mínimo: 2 chamadas sem total informado");
  // The daily budget of the card is changed where it always was.
  expect(within(card!).getByRole("link", { name: "Alterar no cartão do provedor" })).toHaveAttribute("href", "#/providers");
  expect(within(card!).queryByRole("button")).toBeNull();
  // Each budget has its own scope, so the filters of the page are not shown.
  expect(screen.queryByRole("combobox", { name: "Projeto da orquestração" })).toBeNull();
});

it("explains that nothing is blocked before the activation and gives the command", async () => {
  const { client } = fakeClient(view({ stage: "legacy", budgets: [] }));
  show(client);
  expect(await screen.findByText("Orçamentos ainda não ativos.")).toBeInTheDocument();
  expect(screen.getByText("eleazar consumption activate history")).toBeInTheDocument();
  expect(screen.getByText("Inativo")).toBeInTheDocument();
});

it("adds, replaces and removes budgets without losing the others", async () => {
  const { client, saveBudgets } = fakeClient(view());
  show(client);
  const user = userEvent.setup();
  await chooseOption(user, "Escopo do orçamento", "Automação");
  await chooseOption(user, "Alvo do orçamento", "Análise diária");
  await chooseOption(user, "Período do orçamento", "Semanal");
  const limit = screen.getByLabelText("Limite em tokens");
  await user.type(limit, "abc");
  expect(screen.getByRole("button", { name: "Salvar orçamento" })).toBeDisabled();
  await user.clear(limit);
  await user.type(limit, "50.000");
  await user.click(screen.getByRole("button", { name: "Salvar orçamento" }));
  const automation = { scope: "automation", target: "a1", period: "weekly", limit: 50_000 };
  await waitFor(() => expect(saveBudgets).toHaveBeenLastCalledWith({ ...view().budget, rules: [...view().budget.rules, automation] }));
  expect(await screen.findByText("Orçamento salvo.")).toBeInTheDocument();

  await chooseOption(user, "Escopo do orçamento", "Tudo no Eleazar");
  await chooseOption(user, "Período do orçamento", "Diário");
  await user.type(screen.getByLabelText("Limite em tokens"), "2000");
  await user.click(screen.getByRole("button", { name: "Salvar orçamento" }));
  await waitFor(() => expect(saveBudgets).toHaveBeenLastCalledWith(expect.objectContaining({ rules: [automation, { scope: "global", target: null, period: "daily", limit: 2_000 }] })));
  await user.click(await screen.findByRole("button", { name: "Remover Orçamento semanal da automação: Análise diária" }));
  await waitFor(() => expect(saveBudgets).toHaveBeenLastCalledWith(expect.objectContaining({ rules: [{ scope: "global", target: null, period: "daily", limit: 2_000 }] })));
});

it("only saves increasing percentages and keeps what was typed when the host refuses", async () => {
  const { client, saveBudgets } = fakeClient(view());
  show(client);
  const user = userEvent.setup();
  const block = await screen.findByLabelText("Bloqueio (%)");
  const save = screen.getByRole("button", { name: "Salvar percentuais" });
  expect(save).toBeDisabled();
  await user.clear(block);
  await user.type(block, "80");
  expect(save).toBeDisabled();
  expect(screen.getByRole("alert")).toHaveTextContent("não pode passar do bloqueio");
  await user.clear(block);
  await user.type(block, "95");
  saveBudgets.mockRejectedValueOnce(new Error("Banco em uso."));
  await user.click(save);
  expect(await screen.findByText("Banco em uso.")).toBeInTheDocument();
  expect(block).toHaveValue("95");
  await user.click(save);
  expect(saveBudgets).toHaveBeenLastCalledWith({ ...view().budget, blockPercent: 95 });
});

it("alerts on any page only while an active budget passed a limit", async () => {
  const first = render(<BudgetAlerts client={fakeClient(view({ budgets: [status(), status({ period: "weekly", state: "warning", used: 700, percent: 70 })] })).client} projects={[project]} />);
  const alert = await screen.findByRole("alert");
  expect(alert).toHaveTextContent("Bloqueado: orçamento diário global em 90%");
  expect(alert).toHaveTextContent("Há mais 1 em alerta. A conta inclui o chat.");
  expect(within(alert).getByRole("link")).toHaveAttribute("href", "#/orchestration?view=budgets");
  first.unmount();
  for (const quiet of [view({ stage: "history" }), view({ budgets: [status({ state: "ok" })] })]) {
    const { client } = fakeClient(quiet);
    const { container, unmount } = render(<BudgetAlerts client={client} projects={[]} />);
    await waitFor(() => expect(client.getConsumption).toHaveBeenCalled());
    expect(container).toBeEmptyDOMElement();
    unmount();
  }
  expect(render(<BudgetAlerts client={{} as ControlRoomClient} projects={[]} />).container).toBeEmptyDOMElement();
});

it("keeps the view in the address", () => {
  expect(orchestrationHash("", "", "budgets")).toBe("#/orchestration?view=budgets");
  expect(orchestrationRoute("#/orchestration?view=budgets")).toEqual({ projectId: "", areaId: "", view: "budgets" });
});
