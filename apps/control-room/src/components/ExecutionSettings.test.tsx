import { cleanup, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ExecutionSettings } from "./ExecutionSettings.js";
import { TaskComposer } from "./TaskComposer.js";
import { resolveExecutionSettings } from "../services/execution-settings.js";
import { chooseOption, openOptions, selectValue } from "../test-utils/chooseOption.js";
import type { ControlRoomClient, ExecutionSettings as Settings, ExecutionSettingsView, Project, ProviderExecutionCapabilities, ProviderStatus } from "../services/contracts.js";

afterEach(cleanup);

const folder = { id: "directory-1", name: "Código", path: "C:/project", createdAt: "2026-01-01T00:00:00Z", isGitRepository: true };
const project = { id: "project-1", name: "Projeto", path: "C:/project", directories: [folder] } as unknown as Project;

const codex: ProviderExecutionCapabilities = { provider: "codex", label: "Codex", enabled: true, checkedAt: "2026-12-28T12:00:00.000Z",
  restricted: { state: "available", reason: null, kind: "agent_mode", mode: "read-only" },
  thoughtLevel: { state: "available", reason: null, options: [{ id: "low", name: "Baixo" }, { id: "high", name: "Alto" }], current: "low", model: "base" },
  area: { state: "unavailable", reason: "Sem sessão limitada à Área." }, group: { state: "unavailable", reason: "Ainda permite ferramentas." } };
const claude: ProviderExecutionCapabilities = { provider: "claude", label: "Claude Code", enabled: true, checkedAt: null,
  restricted: { state: "available", reason: null, kind: "read_tools", mode: null },
  thoughtLevel: { state: "unknown", reason: "Nenhuma sessão recente informou isto.", options: [], current: null, model: null },
  area: { state: "available", reason: null }, group: { state: "unknown", reason: "Conferido ao abrir o grupo." } };
const fourth: ProviderExecutionCapabilities = { ...claude, provider: "quarto", label: "Quarto",
  restricted: { state: "unavailable", reason: "Este provedor não oferece um modo restrito.", kind: null, mode: null } };

function view(global: Settings, own: Settings = {}, fields: Partial<ExecutionSettingsView> = {}): ExecutionSettingsView {
  return { global, project: own, effective: resolveExecutionSettings(global, own), autonomyActive: false, providers: [codex, claude, fourth], ...fields };
}
/** Keeps what was saved, as the host does. */
function fakeClient(global: Settings = {}, own: Settings = {}, fields: Partial<ExecutionSettingsView> = {}) {
  const saved = { global, own };
  const current = (projectId?: string) => view(saved.global, projectId ? saved.own : {}, fields);
  const getExecutionSettings = vi.fn(async (projectId?: string) => current(projectId));
  const saveExecutionSettings = vi.fn(async (settings: Settings | null, projectId?: string) => {
    if (projectId) saved.own = settings ?? {}; else saved.global = settings ?? {};
    return current(projectId);
  });
  const verifyProvider = vi.fn(async () => []);
  return { client: { getExecutionSettings, saveExecutionSettings, verifyProvider } as unknown as ControlRoomClient, getExecutionSettings, saveExecutionSettings, verifyProvider };
}
const mode = () => screen.findByRole("combobox", { name: "Modo de execução" });
const level = (label: string) => screen.findByRole("combobox", { name: `Nível de raciocínio de ${label}` });

describe("Configurações de execução", () => {
  it("mostra a herança, avisa quando o projeto deixa a restrição e restaura", async () => {
    const user = userEvent.setup();
    const { client, saveExecutionSettings } = fakeClient({ mode: "restricted", thoughtLevels: { codex: "high" } });
    render(<ExecutionSettings client={client} projects={[project]} />);
    await chooseOption(user, "Escopo das configurações de execução", "project-1");
    expect(await mode()).toHaveTextContent("Herdar do global · Restrito");
    expect(await level("Codex")).toHaveTextContent("Herdar do global · Alto");
    const result = screen.getByRole("region", { name: "Resultado das configurações" });
    expect(result).toHaveTextContent("Modo herdado do global.");
    expect(result).toHaveTextContent("Codex: Alto (herdado do global)");
    expect(screen.getByRole("button", { name: "Restaurar herança" })).toBeDisabled();

    await chooseOption(user, await mode(), "standard");
    await chooseOption(user, await level("Codex"), "default");
    expect(screen.getByText(/deixa de seguir o modo restrito do global/)).toBeInTheDocument();
    expect(result).toHaveTextContent("Prévia após salvar · Padrão");
    await user.click(screen.getByRole("button", { name: "Salvar configurações" }));
    expect(saveExecutionSettings).toHaveBeenLastCalledWith({ mode: "standard", thoughtLevels: { codex: null } }, "project-1");
    expect(await screen.findByText("Configurações do projeto salvas.")).toHaveAttribute("role", "status");

    await user.click(screen.getByRole("button", { name: "Restaurar herança" }));
    await user.click(screen.getByRole("button", { name: "Salvar configurações" }));
    expect(saveExecutionSettings).toHaveBeenLastCalledWith(null, "project-1");
    expect(await mode()).toHaveTextContent("Herdar do global · Restrito");
  });

  it("separa disponível, indisponível e desconhecido e só oferece níveis anunciados", async () => {
    const user = userEvent.setup();
    const { client } = fakeClient({ thoughtLevels: { claude: "max" } });
    render(<ExecutionSettings client={client} projects={[]} />);
    const group = async (name: string) => within(await screen.findByRole("group", { name }));
    const codexGroup = await group("Codex");
    expect(codexGroup.getByText(/Usa o modo read-only do próprio agente/)).toBeInTheDocument();
    expect(codexGroup.getByText("Sem sessão limitada à Área.")).toBeInTheDocument();
    expect(codexGroup.getByText("Ainda permite ferramentas.")).toBeInTheDocument();
    const claudeGroup = await group("Claude Code");
    expect(claudeGroup.getAllByText("Desconhecido")).toHaveLength(2);
    expect(claudeGroup.getByText("Sem verificação recente.")).toBeInTheDocument();
    expect((await group("Quarto")).getByText("Este provedor não oferece um modo restrito.")).toBeInTheDocument();

    expect((await openOptions(user, await level("Codex"))).map((option) => option.dataset.value)).toEqual(["", "default", "level:low", "level:high"]);
    await user.keyboard("{Escape}");
    // A saved level the provider has not confirmed stays visible instead of being replaced.
    expect(selectValue(await level("Claude Code"))).toBe("level:max");
    expect((await openOptions(user, await level("Claude Code"))).at(-1)).toHaveTextContent("Ainda não conferido com o provedor");
  });

  it("avisa que Áreas e perfis de autonomia não combinam com o modo restrito", async () => {
    const user = userEvent.setup();
    const { client } = fakeClient({}, {}, { autonomyActive: true });
    render(<ExecutionSettings client={client} projects={[]} />);
    expect(await mode()).toBeInTheDocument();
    expect(screen.queryByText(/Tarefas de Área são recusadas/)).not.toBeInTheDocument();
    await chooseOption(user, await mode(), "restricted");
    expect(screen.getByText(/Tarefas de Área são recusadas/)).toBeInTheDocument();
    expect(screen.getByText(/Há um perfil de autonomia ativo/)).toBeInTheDocument();
  });

  it("verifica um provedor sem perder o que ainda não foi salvo", async () => {
    const user = userEvent.setup();
    const { client, getExecutionSettings, verifyProvider } = fakeClient();
    render(<ExecutionSettings client={client} projects={[]} />);
    await chooseOption(user, await mode(), "restricted");
    getExecutionSettings.mockResolvedValueOnce(view({}, {}, { providers: [codex, { ...claude, checkedAt: "2026-12-28T13:00:00.000Z",
      thoughtLevel: { state: "available", reason: null, options: [{ id: "max", name: "Máximo" }], current: "max", model: "opus" } }] }));
    await user.click(screen.getByRole("button", { name: "Verificar Claude Code" }));
    expect(verifyProvider).toHaveBeenCalledWith("claude");
    expect(await screen.findByText("Máximo · modelo opus")).toBeInTheDocument();
    expect(selectValue(await mode())).toBe("restricted");
    expect(screen.getByText("Alterações não salvas")).toBeInTheDocument();
  });

  it("mantém a escolha e mostra o motivo quando o servidor recusa", async () => {
    const user = userEvent.setup();
    const { client, saveExecutionSettings } = fakeClient();
    saveExecutionSettings.mockRejectedValueOnce(new Error("Provedor removido."));
    render(<ExecutionSettings client={client} projects={[]} />);
    await chooseOption(user, await level("Codex"), "level:high");
    await user.click(screen.getByRole("button", { name: "Salvar configurações" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("Provedor removido.");
    expect(selectValue(await level("Codex"))).toBe("level:high");
  });

  it("informa quando o servidor local é anterior a estas configurações", () => {
    render(<ExecutionSettings client={{} as ControlRoomClient} projects={[]} />);
    expect(screen.getByRole("alert")).toHaveTextContent("Este servidor local não oferece estas configurações.");
  });
});

describe("Aviso antes de executar", () => {
  const status = (provider: string, label: string) => ({ provider, label, available: true, authenticated: true, transport: "legacy", roles: { implementer: true, reviewer: false },
    preferences: { enabled: true, automatic: true, defaultModel: null }, usage: {} }) as unknown as ProviderStatus;
  const composer = (settings: ExecutionSettingsView) => render(<TaskComposer initialProjectId="project-1" busy={false} error="" projects={[project]}
    providers={[status("codex", "Codex"), status("quarto", "Quarto")]} onSubmit={vi.fn()} onRegisterProject={vi.fn()}
    client={{ getExecutionSettings: async () => settings, getAutonomy: async () => ({ global: null, project: null, effective: null }),
      getPurposeDefaults: async () => ({ global: {}, project: {} }) } as unknown as ControlRoomClient} />);

  it("mostra o modo em vigor e bloqueia um provedor sem modo restrito", async () => {
    const user = userEvent.setup();
    composer(view({ mode: "restricted", thoughtLevels: { codex: "high" } }));
    expect(await screen.findByText(/Modo restrito: o agente não recebe nenhuma permissão/)).toHaveTextContent("Nível de raciocínio: Codex, Alto.");
    expect(screen.getByRole("button", { name: "Criar e executar" })).toBeEnabled();
    await chooseOption(user, screen.getByRole("combobox", { name: "Provedor que executa" }), "quarto");
    expect(screen.getByRole("alert")).toHaveTextContent("Quarto não executa em modo restrito.");
    expect(screen.getByRole("button", { name: "Criar e executar" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "Só salvar na fila" })).toBeEnabled();
  });
});
