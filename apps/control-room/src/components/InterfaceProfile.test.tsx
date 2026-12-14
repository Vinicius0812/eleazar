import { cleanup, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";

import { App } from "../App.js";
import { InterfaceQuestionnaire, InterfaceWelcome, WorkspaceGuide, useInterfacePreference } from "./InterfaceProfile.js";
import type { ControlRoomClient, ProviderStatus } from "../services/contracts.js";
import { chooseOption, selectValue } from "../test-utils/chooseOption.js";

function ProfileFixture({ settings = false }: { settings?: boolean }) {
  const [preference, save] = useInterfacePreference();
  return <>
    <output>Modo: {preference?.mode ?? "sem escolha"}</output>
    {settings ? <InterfaceQuestionnaire current={preference} onSave={save} />
      : !preference && <InterfaceWelcome onSave={save} onSkip={save} />}
  </>;
}

function provider(overrides: Partial<ProviderStatus> = {}): ProviderStatus {
  return {
    provider: "claude", label: "Claude", available: true, authenticated: true,
    detail: "", version: null, executable: null, transport: "acp",
    roles: { implementer: true, reviewer: false }, login: { command: "", hint: "" },
    preferences: { enabled: true, automatic: true, executablePath: null, defaultModel: null },
    verification: null, fetchedAt: "", usage: {
      source: "unavailable", usedPercent: null, resetAt: null, windowDurationMins: null,
      totalTokens: null, lifetimeTokens: null, todayTokens: null,
    },
    ...overrides,
  };
}

afterEach(() => {
  window.localStorage.clear();
  window.history.replaceState(null, "", "/");
  delete document.documentElement.dataset.theme;
  document.documentElement.style.colorScheme = "";
});

describe("Interface profile", () => {
  it("recommends Técnica from the three answers, but saves an explicit override", async () => {
    const user = userEvent.setup();
    render(<ProfileFixture />);
    await user.click(screen.getByText("Personalize o Eleazar"));
    await chooseOption(user, screen.getByLabelText("Você trabalha com TI?"), "yes");
    await chooseOption(user, screen.getByLabelText("Quanto você já usou ferramentas de IA?"), "regular");
    await chooseOption(user, screen.getByLabelText("Quanto você já usou Git?"), "some");
    expect(screen.getByRole("radio", { name: /Técnica · sugerida/ })).toBeChecked();
    await user.click(screen.getByRole("radio", { name: /Guiada/ }));
    await user.click(screen.getByRole("button", { name: "Salvar interface" }));
    expect(screen.getByText("Modo: guided")).toBeVisible();
    cleanup();
    render(<ProfileFixture settings />);
    expect(screen.getByRole("radio", { name: /Guiada/ })).toBeChecked();
    expect(selectValue(screen.getByLabelText("Quanto você já usou Git?"))).toBe("some");
    await user.click(screen.getByRole("radio", { name: /Técnica/ }));
    await user.click(screen.getByRole("button", { name: "Salvar interface" }));
    expect(screen.getByText("Modo: technical")).toBeVisible();
  });

  it("skips without requiring answers and leaves the choice editable", async () => {
    const user = userEvent.setup();
    render(<ProfileFixture />);
    await user.click(screen.getByRole("button", { name: "Pular personalização" }));
    expect(screen.queryByRole("region", { name: "Configuração inicial" })).not.toBeInTheDocument();
    cleanup();
    render(<ProfileFixture settings />);
    expect(selectValue(screen.getByLabelText("Você trabalha com TI?"))).toBe("");
    await user.click(screen.getByRole("button", { name: "Salvar interface" }));
    expect(screen.getByText("Modo: guided")).toBeVisible();
  });

  it("points to project setup and does not present an unverified account as connected", async () => {
    const user = userEvent.setup();
    const setup = vi.fn();
    const props = { projects: [], providersLoading: false, providersError: "", onAddProject: setup };
    const { rerender } = render(<WorkspaceGuide {...props} providers={[provider({ authenticated: null })]} />);
    expect(screen.getByText(/a conta ainda não foi confirmada/)).toBeVisible();
    expect(screen.getByRole("link", { name: "Ver provedores" })).toHaveAttribute("href", "#/providers");
    expect(screen.getByText(/GitHub é um serviço separado/)).toHaveTextContent("não pode desfazer automaticamente");
    await user.click(screen.getByRole("button", { name: "Cadastrar projeto" }));
    expect(setup).toHaveBeenCalledOnce();
    rerender(<WorkspaceGuide {...props} providers={[provider()]} />);
    expect(within(screen.getByRole("list")).getByText("Claude conectado.")).toBeVisible();
  });

  it("shows onboarding on the chat of a fresh workspace, and opens guided project setup", async () => {
    window.location.hash = "#/chat";
    const client: Pick<ControlRoomClient, "getSnapshot" | "listConversations" | "getConversationSpaceSettings" | "getProviderStatuses" | "listSkills" | "listAgents"> = {
      getSnapshot: async () => ({ projects: [], tasks: [], runs: [], alerts: [], approvals: [], logs: [] }),
      listConversations: async () => [],
      getConversationSpaceSettings: async () => ({ space: "code", defaultMode: "coordinator", model: null, activeModel: null, models: [] }),
      getProviderStatuses: async () => [],
      listSkills: async () => [],
      listAgents: async () => [],
    };
    const user = userEvent.setup();
    render(<App client={client as ControlRoomClient} />);
    const intro = await screen.findByRole("region", { name: "Configuração inicial" });
    await user.click(within(intro).getByText("Personalize o Eleazar"));
    await user.click(within(intro).getByRole("button", { name: "Salvar interface" }));
    expect(intro).not.toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Cadastrar projeto" }));
    const dialog = await screen.findByRole("dialog", { name: "Cadastrar projeto local" });
    expect(within(dialog).getByLabelText("Caminho completo da pasta")).toBeInTheDocument();
    expect(within(dialog).getByText(/editam os arquivos originais/)).toBeInTheDocument();
  });
});
