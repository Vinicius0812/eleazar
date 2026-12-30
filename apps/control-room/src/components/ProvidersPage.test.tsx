import { cleanup, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";

import type { ProviderStatus } from "../services/contracts.js";
import { ProvidersPage, providerState } from "./ProvidersPage.js";
import { chooseOption, selectValue } from "../test-utils/chooseOption.js";

afterEach(cleanup);

function status(provider: string, fields: Partial<ProviderStatus> = {}): ProviderStatus {
  return { provider, label: provider.toUpperCase(), available: true, authenticated: true, version: "1.2.3", detail: "Detalhe da CLI.", executable: { path: `C:\\bin\\${provider}.exe`, source: "user" },
    transport: "acp", roles: { implementer: true, reviewer: true }, login: { command: `${provider} login`, hint: "Entre na sua conta." },
    preferences: { enabled: true, automatic: true, executablePath: null, defaultModel: null }, verification: null, fetchedAt: "2026-01-01T00:00:00.000Z",
    usage: { source: "eleazar_executions", usedPercent: null, resetAt: null, windowDurationMins: null, totalTokens: 1_200, lifetimeTokens: null, todayTokens: null }, ...fields };
}
const verification = { connected: true, authenticated: true, detail: "ok", models: [{ id: "m-a", name: "Modelo A" }], defaultModel: "m-a", checkedAt: "2026-01-01T00:00:00.000Z" };

function show(providers: ProviderStatus[], pending: string | null = null) {
  const onVerify = vi.fn(); const onChange = vi.fn(); const onUpdate = vi.fn();
  render(<ProvidersPage providers={providers} loading={false} error="" pending={pending} onVerify={onVerify} onChange={onChange} onUpdate={onUpdate} />);
  return { onVerify, onChange, onUpdate, card: (name: string) => within(screen.getByRole("article", { name })) };
}

describe("ProvidersPage", () => {
  it.each([
    ["codex", "npm install -g @openai/codex@latest", "codex-cli 0.177.1"],
    ["claude", "claude update", "2.1.346"],
    ["antigravity", "agy update", "1.5.30"],
  ])("sends %s and the confirmed local and stable versions after explicit confirmation", async (provider, updateCommand, version) => {
    const latest = "9.0.0";
    const { card, onUpdate } = show([status(provider, { updateCommand, version, updateAvailability: { state: "available", version: latest } })]);
    const view = card(provider.toUpperCase());
    const user = userEvent.setup();
    await user.click(view.getByRole("button", { name: "Atualizar CLI" }));
    expect(view.getByText(updateCommand.replace(/@latest$/, `@${latest}`))).toBeInTheDocument();
    const confirmation = within(view.getByRole("region", { name: `Atualização do ${provider.toUpperCase()}` }));
    expect(confirmation.getByText(`C:\\bin\\${provider}.exe`)).toBeInTheDocument();
    expect(confirmation.getByText(latest)).toBeInTheDocument();
    expect(onUpdate).not.toHaveBeenCalled();
    await user.click(view.getByRole("button", { name: "Confirmar atualização" }));
    expect(onUpdate).toHaveBeenCalledWith(provider, version, latest);
  });
  it("keeps duplicate installations collapsed and marks the active copy when opened", async () => {
    const { card } = show([
      status("claude", { installations: [
        { path: "C:\\npm\\claude.cmd", method: "npm", version: "2.1.341", active: true },
        { path: "C:\\Users\\p\\.local\\bin\\claude.exe", method: "native", version: "2.1.332", active: false },
      ] }),
      status("codex", { installations: [
        { path: "C:\\npm\\codex.cmd", method: "npm", version: "0.177.1", active: true },
        { path: "C:\\OpenAI\\Codex\\bin\\codex.exe", method: "desktop", version: null, active: false },
      ] }),
      status("antigravity", { installations: [{ path: "C:\\agy\\bin\\agy.exe", method: "native", version: "1.5.29", active: true }] }),
      status("quarto"),
    ]);
    const user = userEvent.setup();
    const claudeSummary = card("CLAUDE").getByText("2 instalações do CLAUDE");
    expect(claudeSummary.closest("details")).not.toHaveAttribute("open");
    await user.click(claudeSummary);
    const claude = within(claudeSummary.closest("details")!);
    const [npm, native] = claude.getAllByRole("listitem");
    expect(npm).toHaveTextContent("2.1.341npmEm uso pelo EleazarC:\\npm\\claude.cmd");
    expect(native).toHaveTextContent("2.1.332Instalador nativoC:\\Users\\p\\.local\\bin\\claude.exe");
    expect(claude.getAllByText("Em uso pelo Eleazar")).toHaveLength(1);
    expect(claude.getByText(/atualizar uma não atualiza as outras/)).toBeInTheDocument();
    expect(claude.getByText(/remova a outra/)).toBeInTheDocument();
    const codexSummary = card("CODEX").getByText("2 instalações do CODEX");
    await user.click(codexSummary);
    const codex = within(codexSummary.closest("details")!);
    expect(codex.getByText("Versão não informada")).toBeInTheDocument();
    expect(codex.queryByText(/remova/)).not.toBeInTheDocument();
    expect(codex.getByText(/não precisa ser removida/)).toBeInTheDocument();
    expect(card("ANTIGRAVITY").queryByText(/instalações do/)).not.toBeInTheDocument();
    expect(card("QUARTO").queryByText(/instalações do/)).not.toBeInTheDocument();
  });
  it("shows the active version and keeps the update button hidden when current or unverified", () => {
    const { card } = show([
      status("codex", { version: "codex-cli 0.177.1", updateCommand: "npm install", updateAvailability: { state: "unavailable" } }),
      status("antigravity", { updateCommand: "agy update", interactiveLogin: true, updateAvailability: { state: "current", version: "1.2.3" } }),
    ]);
    const codex = card("CODEX");
    expect(codex.getByText("0.177.1")).toBeVisible();
    expect(codex.getByText("Consulta de versões indisponível")).toBeVisible();
    expect(codex.getByRole("button", { name: "Como atualizar" })).toHaveClass("text-button");
    expect(codex.queryByRole("button", { name: "Atualizar CLI" })).not.toBeInTheDocument();
    const agy = card("ANTIGRAVITY");
    expect(agy.getByText("Versão atualizada")).toBeVisible();
    expect(agy.queryByRole("button", { name: "Atualizar CLI" })).not.toBeInTheDocument();
  });
  it("guides installation, updates and unknown login without running commands", async () => {
    const { card } = show([
      status("codex", { available: false, authenticated: null, executable: null }),
      status("claude", { authenticated: null }),
      status("quarto", { authenticated: false, executable: { path: "C:\\custom\\quarto.exe", source: "descriptor" } }),
    ]);
    const user = userEvent.setup();
    expect(card("CODEX").getByRole("button", { name: "Instalar / Baixar" })).toBeInTheDocument();
    expect(card("CODEX").getByText("npm install -g @openai/codex")).toBeInTheDocument();
    expect(card("CODEX").getByRole("link", { name: /documentação oficial/ })).toHaveAttribute("href", "https://learn.chatgpt.com/docs/codex/cli");
    await user.click(card("CLAUDE").getByRole("button", { name: "Entrar na conta" }));
    expect(card("CLAUDE").getByText("claude auth login")).toBeInTheDocument();
    await user.click(card("CLAUDE").getByRole("button", { name: "Como atualizar" }));
    expect(card("CLAUDE").getByText(/mesmo método/)).toBeInTheDocument();
    expect(card("CLAUDE").queryByRole("button", { name: "Copiar comando" })).not.toBeInTheDocument();
    await user.click(card("QUARTO").getByRole("button", { name: "Entrar na conta" }));
    expect(card("QUARTO").getByText(/provedor é personalizado/)).toBeInTheDocument();
    expect(card("QUARTO").queryByRole("button", { name: "Copiar comando" })).not.toBeInTheDocument();
  });
  it("shows the quota the Automatico reads and saves the daily budget", async () => {
    const quota = { usedPercent: 100, source: "budget" as const, dailyTokenBudget: 1_000, todayTokens: 1_000, state: "exhausted" as const };
    const { card, onChange } = show([status("codex", { usage: { ...status("codex").usage, todayTokens: 1_000, quota }, preferences: { enabled: true, automatic: true, executablePath: null, defaultModel: null, dailyTokenBudget: 1_000 } })]);
    const panel = within(card("CODEX").getByRole("region", { name: "Uso e cota do CODEX" }));
    expect(panel.getByText("Cota esgotada · fora do Automático")).toBeInTheDocument();
    expect(panel.getByText(/1\.000 de 1\.000 tokens hoje/)).toBeInTheDocument();
    const input = panel.getByLabelText(/Orçamento diário/);
    const user = userEvent.setup();
    await user.clear(input);
    await user.type(input, "5000");
    await user.click(panel.getByRole("button", { name: "Salvar orçamento" }));
    expect(onChange).toHaveBeenCalledWith("codex", { dailyTokenBudget: 5000 });
    await user.clear(input);
    await user.click(panel.getByRole("button", { name: "Salvar orçamento" }));
    expect(onChange).toHaveBeenLastCalledWith("codex", { dailyTokenBudget: null });
  });

  it("separates local consumption, account quota and credits in the unified reading", () => {
    const none = { tokens: null, calls: 0, withoutTotal: 0, apiTokens: null };
    const local = { daily: { tokens: 900, calls: 3, withoutTotal: 1, apiTokens: 100 }, weekly: { tokens: null, calls: 2, withoutTotal: 2, apiTokens: null }, monthly: none, total: none };
    const budget = { scope: "provider" as const, target: "codex", period: "weekly" as const, limit: 1_000, source: "rule" as const, used: 900, withoutTotal: 0, percent: 90, state: "blocked" as const,
      since: "2026-12-28T03:00:00.000Z", renewsAt: "2027-01-04T03:00:00.000Z" };
    const base = status("codex").usage;
    const { card } = show([
      status("codex", { usage: { ...base, source: "codex_account", usedPercent: 35, local, budgets: [budget], credits: { hasCredits: true, unlimited: false, balance: "12.50" },
        quota: { usedPercent: 90, source: "budget", dailyTokenBudget: null, todayTokens: null, state: "exhausted", budget } } }),
      status("claude", { usage: { ...base, local, credits: null } }), status("antigravity")]);
    const codex = card("CODEX").getByRole("region", { name: "Uso e cota do CODEX" });
    expect(codex).toHaveTextContent("90% do orçamento semanal do provedor (900 de 1.000 tokens)");
    expect(codex).toHaveTextContent("Hoje: 900 tokens · mínimo, 1 sem total · 100 por chave de API");
    expect(codex).toHaveTextContent("Nesta semana: tokens não informados");
    expect(codex).toHaveTextContent("Neste mês: nenhuma chamada");
    expect(codex).toHaveTextContent("Cota da conta35% usada");
    expect(codex).toHaveTextContent("Saldo informado pela conta: 12.50. O Eleazar não os usa como orçamento.");
    expect(codex).toHaveTextContent("Este orçamento inclui o chat");
    const claude = card("CLAUDE").getByRole("region", { name: "Uso e cota do CLAUDE" });
    expect(claude).toHaveTextContent("Cota da contaNão informada pelo provedor.");
    expect(claude).toHaveTextContent("Créditos extrasNão informados.");
    expect(card("ANTIGRAVITY").queryByText("Créditos extras")).toBeNull();
  });

  it("shows state and login on the card and keeps model, executable, Automático and budget in Ajustes", () => {
    const { card } = show([status("codex", { authenticated: false })]);
    const view = card("CODEX");
    expect(view.getByText("Falta entrar na conta")).toBeInTheDocument();
    expect(view.getByRole("button", { name: "Entrar na conta" })).toBeInTheDocument();
    const settings = view.getByText(/^Ajustes/).closest("details")!;
    expect(settings).not.toHaveAttribute("open");
    for (const name of ["Participa do Automático", "Modelo padrão", "Caminho do executável", "Orçamento diário do Automático (tokens)"]) {
      expect(settings).toContainElement(view.getByLabelText(name));
    }
    expect(settings).not.toContainElement(view.getByRole("button", { name: /Verificar conexão/ }));
  });

  it("names the state from the reported facts", () => {
    expect(providerState(status("a")).label).toBe("Pronto");
    expect(providerState(status("a", { authenticated: null })).label).toBe("Login não confirmado");
    expect(providerState(status("a", { authenticated: false })).label).toBe("Falta entrar na conta");
    expect(providerState(status("a", { available: false, authenticated: null })).label).toBe("Não encontrado");
    expect(providerState(status("a", { verification: { ...verification, connected: false } })).label).toBe("Conexão falhou");
    expect(providerState(status("a", { preferences: { enabled: false, automatic: true, executablePath: null, defaultModel: null } })).label).toBe("Desativado");
  });

  it("shows the official login command only while the login is not confirmed, without any credential field", async () => {
    const { card, onVerify } = show([status("codex", { authenticated: false }), status("claude")]);
    await userEvent.setup().click(card("CODEX").getByRole("button", { name: "Entrar na conta" }));
    expect(card("CODEX").getByText("codex login")).toBeInTheDocument();
    expect(card("CLAUDE").queryByText("claude login")).not.toBeInTheDocument();
    expect(document.querySelector("input[type=password]")).toBeNull();
    await userEvent.setup().click(card("CODEX").getByRole("button", { name: /Verificar conexão/ }));
    expect(onVerify).toHaveBeenCalledWith("codex");
  });

  it("lists any registered provider and explains why a connection failed", () => {
    const { card } = show([status("quarto", { verification: { ...verification, connected: false, detail: "A conexao ACP falhou: codigo 3" } })]);
    expect(card("QUARTO").getByText(/codigo 3/)).toBeInTheDocument();
    expect(card("QUARTO").getByText("1.200 tokens no Eleazar")).toBeInTheDocument();
  });

  it("changes participation, default model and executable path", async () => {
    const { card, onChange } = show([status("codex", { verification, preferences: { enabled: true, automatic: true, executablePath: "C:\\antigo\\codex.exe", defaultModel: null } })]);
    const user = userEvent.setup();
    await user.click(card("CODEX").getByLabelText("Participa do Automático"));
    expect(onChange).toHaveBeenLastCalledWith("codex", { automatic: false });
    await user.click(card("CODEX").getByLabelText("Ativo"));
    expect(onChange).toHaveBeenLastCalledWith("codex", { enabled: false });
    await chooseOption(user, card("CODEX").getByLabelText("Modelo padrão"), "m-a");
    expect(onChange).toHaveBeenLastCalledWith("codex", { defaultModel: "m-a" });
    const path = card("CODEX").getByLabelText("Caminho do executável");
    expect(card("CODEX").getByRole("button", { name: "Salvar caminho" })).toBeDisabled();
    await user.clear(path);
    await user.type(path, "C:\\novo\\codex.exe");
    await user.click(card("CODEX").getByRole("button", { name: "Salvar caminho" }));
    expect(onChange).toHaveBeenLastCalledWith("codex", { executablePath: "C:\\novo\\codex.exe" });
    await user.click(card("CODEX").getByRole("button", { name: "Usar detecção automática" }));
    expect(onChange).toHaveBeenLastCalledWith("codex", { executablePath: null });
  });

  it("locks the cards while a check is running", () => {
    const { card } = show([status("codex"), status("claude")], "codex");
    expect(card("CODEX").getByRole("button", { name: "Aguarde…" })).toBeDisabled();
    expect(card("CLAUDE").getByRole("button", { name: /Verificar conexão/ })).toBeDisabled();
  });
});
