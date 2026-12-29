import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, expect, it, vi } from "vitest";

import { AutomationsPage } from "./AutomationsPage.js";
import { chooseOption } from "../test-utils/chooseOption.js";
import type { AutomationRun, AutomationView, ControlRoomClient, Project, ProviderStatus } from "../services/contracts.js";

const at = "2026-12-28T12:00:00.000Z";
const project: Project = { id: "p1", name: "Eleazar", path: "C:/dev/eleazar", isolation: "worktree", createdAt: at, directories: [{ id: "d1", name: "raiz", path: "C:/dev/eleazar", createdAt: at, isGitRepository: true }] };
const automation: AutomationView = {
  id: "a1", name: "Revisão diária", description: "", projectId: "p1", directoryId: "d1", prompt: "Analise os riscos", provider: "auto", model: null, lean: false,
  schedule: { type: "daily", time: "09:00", timeZone: "America/Sao_Paulo" },
  limits: { maxRunsPerDay: 5, maxConsecutiveFailures: 3, minQuotaPercent: 15, permissionTimeoutMinutes: 5, allowUnverifiedQuota: false },
  status: "disabled", statusReason: null, nextRunAt: null, consecutiveFailures: 0, revision: 4, createdAt: at, updatedAt: at, lastRun: null
};
const run = (id: string, extra: Partial<AutomationRun>): AutomationRun => ({ id, automationId: "a1", trigger: "schedule", scheduledAt: at, missedCount: 0, status: "completed", reasonCode: null, reason: null,
  taskId: null, executionId: null, provider: null, model: null, usage: null, quota: null, createdAt: at, finishedAt: at, ...extra });

function setup(items: AutomationView[] = [automation], extra: Partial<ControlRoomClient> = {}, providers: ProviderStatus[] = []) {
  const api = {
    listAutomations: vi.fn(async () => items),
    createAutomation: vi.fn(async () => automation),
    updateAutomation: vi.fn(async () => automation),
    activateAutomation: vi.fn(async () => automation),
    pauseAutomation: vi.fn(async () => automation),
    runAutomation: vi.fn(async () => run("r0", { status: "dispatching" })),
    listAutomationRuns: vi.fn(async (): Promise<AutomationRun[]> => []),
    ...extra
  };
  render(<AutomationsPage client={api as unknown as ControlRoomClient} projects={[project]} providers={providers} revision={0} />);
  return { api, user: userEvent.setup() };
}
afterEach(() => { vi.restoreAllMocks(); });

it("creates a disabled automation with every limit and no quota consent by default", async () => {
  // The full list has hundreds of zones, slow to query by role in jsdom.
  vi.spyOn(Intl, "supportedValuesOf").mockReturnValue(["UTC"]);
  const { api, user } = setup([]);
  await screen.findByText(/Nenhuma automação ainda/);
  await user.click(screen.getByRole("button", { name: "Nova automação" }));
  const form = within(screen.getByRole("form", { name: "Nova automação" }));
  expect(form.getByLabelText("Nome")).toHaveFocus();
  const consent = form.getByRole("checkbox", { name: "Permitir execução com cota desconhecida" });
  expect(consent).not.toBeChecked();
  expect(consent).toHaveAccessibleDescription(/pode consumir sua conta/);
  await user.type(form.getByLabelText("Nome"), "Riscos");
  await user.type(form.getByLabelText("Pedido"), "Liste os riscos");
  await chooseOption(user, "Fuso horário", "UTC");
  await chooseOption(user, "Repetição", "custom");
  await user.click(form.getByRole("checkbox", { name: "sexta" }));
  const times = form.getByLabelText("Horários, separados por vírgula");
  await user.clear(times);
  await user.type(times, "14:30, 09:00");
  const daily = form.getByLabelText("Execuções por dia (1 a 100)");
  await user.clear(daily);
  await user.type(daily, "2");
  await user.click(form.getByRole("button", { name: "Criar desativada" }));
  await waitFor(() => expect(api.createAutomation).toHaveBeenCalledExactlyOnceWith({
    name: "Riscos", description: "", projectId: "p1", directoryId: "d1", prompt: "Liste os riscos", provider: "auto", model: null, lean: false,
    schedule: { type: "custom", weekdays: [1, 2, 3, 4], times: ["09:00", "14:30"], timeZone: "UTC" },
    limits: { maxRunsPerDay: 2, maxConsecutiveFailures: 3, minQuotaPercent: 15, permissionTimeoutMinutes: 5, allowUnverifiedQuota: false }
  }));
  expect(await screen.findByText(/criada desativada/)).toBeInTheDocument();
});

it("edits over the revision read, sends the consent only when checked and keeps the form on a conflict", async () => {
  const updateAutomation = vi.fn(async () => { throw new Error("A automação foi alterada em outro lugar."); });
  const { user } = setup([automation], { updateAutomation });
  await user.click(await screen.findByRole("button", { name: "Editar Revisão diária" }));
  const form = within(screen.getByRole("form", { name: "Editar Revisão diária" }));
  expect(form.getByRole("combobox", { name: "Projeto" })).toBeDisabled();
  await user.click(form.getByRole("checkbox", { name: "Permitir execução com cota desconhecida" }));
  await user.click(form.getByRole("button", { name: "Salvar automação" }));
  expect(await form.findByRole("alert")).toHaveTextContent("alterada em outro lugar");
  expect(updateAutomation).toHaveBeenCalledExactlyOnceWith("a1", 4, expect.objectContaining({ limits: { ...automation.limits, allowUnverifiedQuota: true } }));
  expect(form.getByLabelText("Nome")).toHaveValue("Revisão diária");
});

it("offers the smaller context only for a provider that has it, off by default and with what is lost", async () => {
  const provider = (id: string, extra: Partial<ProviderStatus> = {}) => ({ provider: id, label: id, transport: "acp", available: true, authenticated: true,
    roles: { implementer: true, reviewer: true }, preferences: { enabled: true, automatic: true, defaultModel: null }, ...extra }) as unknown as ProviderStatus;
  const { api, user } = setup([{ ...automation, provider: "codex" }], { getProviderConfig: vi.fn(async () => { throw new Error("sem catálogo"); }) },
    [provider("codex", { leanExecution: true }), provider("claude")]);
  await user.click(await screen.findByRole("button", { name: "Editar Revisão diária" }));
  const form = within(screen.getByRole("form", { name: "Editar Revisão diária" }));
  const option = () => form.queryByRole("checkbox", { name: "Pedir contexto reduzido" });
  expect(option()).not.toBeChecked();
  expect(option()).toHaveAccessibleDescription(/sem apps e conectores, plugins.*não é garantida/);
  await user.click(option()!);
  await chooseOption(user, "Provedor", "claude");
  expect(option()).toBeNull();
  await chooseOption(user, "Provedor", "codex");
  expect(option()).not.toBeChecked();
  await user.click(option()!);
  await user.click(form.getByRole("button", { name: "Salvar automação" }));
  await waitFor(() => expect(api.updateAutomation).toHaveBeenCalledExactlyOnceWith("a1", 4, expect.objectContaining({ provider: "codex", lean: true })));
});

it("activates, pauses and shows the next run in the time zone of the automation", async () => {
  const active: AutomationView = { ...automation, id: "a2", name: "Semanal", status: "active", nextRunAt: at };
  const { api, user } = setup([automation, active]);
  const card = within(await screen.findByRole("article", { name: "Automação: Semanal" }));
  expect(card.getByText(/09:00$/, { selector: "time" })).toHaveAttribute("datetime", at);
  await user.click(card.getByRole("button", { name: "Pausar Semanal" }));
  await waitFor(() => expect(api.pauseAutomation).toHaveBeenCalledWith("a2"));
  const activate = screen.getByRole("button", { name: "Ativar Revisão diária" });
  await waitFor(() => expect(activate).toBeEnabled());
  await user.click(activate);
  await waitFor(() => expect(api.activateAutomation).toHaveBeenCalledWith("a1"));
});

it("runs only after the confirmation and shows a refusal", async () => {
  const confirm = vi.spyOn(window, "confirm").mockReturnValue(false);
  const runAutomation = vi.fn(async () => { throw new Error("O limite de 5 execuções por dia desta automação foi atingido."); });
  const { user } = setup([automation], { runAutomation });
  const button = await screen.findByRole("button", { name: "Executar Revisão diária agora" });
  await user.click(button);
  expect(runAutomation).not.toHaveBeenCalled();
  confirm.mockReturnValue(true);
  await user.click(button);
  expect(await screen.findByRole("alert")).toHaveTextContent("limite de 5 execuções");
  expect(runAutomation).toHaveBeenCalledExactlyOnceWith("a1");
});

it("shows usage and why times were skipped or missed, and loads older runs", async () => {
  const first = [
    run("r1", { executionId: "e1", provider: "codex", model: "gpt", usage: { total: 1_500 } }),
    run("r2", { status: "skipped", reasonCode: "quota_unverified", reason: "Claude: a cota da conta não pôde ser confirmada." }),
    run("r3", { status: "missed", reasonCode: "missed", reason: "3 horários perdidos: o Eleazar estava fechado.", missedCount: 3 }),
    ...Array.from({ length: 17 }, (_, index) => run(`x${index}`, { executionId: `x${index}` }))
  ];
  const listAutomationRuns = vi.fn(async (_id: string, page?: { before?: string }) => page?.before ? [run("old", { status: "failed", reason: "Falha antiga", executionId: "old" })] : first);
  const { user } = setup([automation], { listAutomationRuns });
  await user.click(await screen.findByRole("button", { name: "Histórico de Revisão diária" }));
  const history = within(await screen.findByRole("region", { name: "Histórico: Revisão diária" }));
  const [done, skipped, missed] = await history.findAllByRole("listitem");
  expect(done).toHaveTextContent(`${(1_500).toLocaleString("pt-BR")} tokens no total`);
  expect(within(done!).getByRole("link")).toHaveAttribute("href", "#/executions/e1");
  expect(skipped).toHaveTextContent("Pulada");
  expect(skipped).toHaveTextContent("a cota da conta não pôde ser confirmada");
  expect(skipped).toHaveTextContent("Sem consumo");
  expect(missed).toHaveTextContent("Horário perdido");
  expect(missed).toHaveTextContent("3 horários perdidos");
  await user.click(history.getByRole("button", { name: "Carregar mais execuções" }));
  expect(await history.findByText("Falha antiga")).toBeInTheDocument();
  expect(listAutomationRuns).toHaveBeenLastCalledWith("a1", { limit: 20, before: "x16" });
  expect(history.queryByRole("button", { name: "Carregar mais execuções" })).toBeNull();
});

it("explains an outdated host", async () => {
  setup([], { listAutomations: vi.fn(async () => { throw new Error("Rota nao encontrada."); }) });
  expect(await screen.findByRole("alert")).toHaveTextContent("Reinicie o Control Room");
});
