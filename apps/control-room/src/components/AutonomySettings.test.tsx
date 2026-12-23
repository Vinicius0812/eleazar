import { cleanup, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AutonomySettings } from "./AutonomySettings.js";
import { TaskComposer } from "./TaskComposer.js";
import { chooseOption } from "../test-utils/chooseOption.js";
import type { AutonomyPolicy, ControlRoomClient, Project, ProviderStatus } from "../services/contracts.js";

afterEach(cleanup);

const global: AutonomyPolicy = { profile: "automatic", rules: {}, paths: [{ path: "src/private", access: "deny" }] };
const project: Project = { id: "project-1", name: "Projeto", path: "C:/project" } as Project;

describe("Autonomy settings", () => {
  it("shows inherited permissions and saves a project override with a clear path warning", async () => {
    const user = userEvent.setup();
    const saveAutonomy = vi.fn(async (policy: AutonomyPolicy | null) => ({ global, project: policy, effective: policy ? {
      profile: policy.profile, rules: { read: "allow" as const, create: "ask" as const, edit: "ask" as const }, paths: policy.paths
    } : { profile: "automatic" as const, rules: { read: "allow" as const, create: "allow" as const, edit: "allow" as const }, paths: global.paths } }));
    const client = { getAutonomy: vi.fn(async () => ({ global, project: null, effective: {
      profile: "automatic" as const, rules: { read: "allow" as const, create: "allow" as const, edit: "allow" as const }, paths: global.paths
    } })), saveAutonomy } as unknown as ControlRoomClient;
    render(<AutonomySettings client={client} projects={[project]} providers={[]} />);
    await chooseOption(user, screen.getByRole("combobox", { name: "Escopo da autonomia" }), "project-1");
    expect(await screen.findByText("Perfil herdado · Automático · global")).toBeInTheDocument();
    await chooseOption(user, screen.getByRole("combobox", { name: "Perfil de autonomia" }), "supervised");
    expect(screen.getByText(/Estas restrições globais deixam de ser herdadas/)).toBeInTheDocument();
    expect(within(screen.getByRole("region", { name: "Permissões efetivas" })).queryByText("src/private")).not.toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Salvar permissões" }));
    expect(saveAutonomy).toHaveBeenCalledWith({ profile: "supervised", rules: {}, paths: [] }, "project-1");
    expect(await screen.findByText("Permissões do projeto salvas.")).toBeInTheDocument();
  });

  it("rejects invalid paths locally before sending a policy", async () => {
    const user = userEvent.setup();
    const saveAutonomy = vi.fn();
    const client = { getAutonomy: vi.fn(async () => ({ global: null, project: null, effective: null })), saveAutonomy } as unknown as ControlRoomClient;
    render(<AutonomySettings client={client} projects={[]} providers={[]} />);
    await chooseOption(user, await screen.findByRole("combobox", { name: "Perfil de autonomia" }), "advanced");
    await user.click(screen.getByRole("button", { name: "Adicionar caminho" }));
    await user.type(screen.getByPlaceholderText("Ex. src/config"), "src/con.txt");
    expect(screen.getByRole("button", { name: "Salvar permissões" })).toBeDisabled();
    expect(saveAutonomy).not.toHaveBeenCalled();
  });

  it("shows the active profile before creating a task and blocks incompatible execution", async () => {
    const client = { getAutonomy: vi.fn(async () => ({ global, project: null, effective: {
      profile: "automatic" as const, rules: { read: "allow" as const, create: "allow" as const, edit: "allow" as const }, paths: global.paths
    } })), getPurposeDefaults: vi.fn(async () => ({ global: {}, project: {} })) } as unknown as ControlRoomClient;
    const folder = { id: "directory-1", name: "Código", path: "C:/project", createdAt: "2026-01-01T00:00:00Z", isGitRepository: true };
    const provider = { provider: "legacy", label: "Legado", available: true, authenticated: true,
      roles: { implementer: true, reviewer: false }, preferences: { enabled: true, automatic: true } } as unknown as ProviderStatus;
    render(<TaskComposer client={client} projects={[{ ...project, directories: [folder] }]} initialProjectId="project-1"
      busy={false} error="" providers={[provider]} onSubmit={vi.fn()} onRegisterProject={vi.fn()} />);
    expect(await screen.findByText("Autonomia · Automático")).toBeInTheDocument();
    expect(screen.getByText("Não há provedor automático compatível disponível. Verifique os provedores em Configurações.")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Criar e executar" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "Só salvar na fila" })).toBeEnabled();
  });

  it("edits Area restrictions and previews inherited rules within the Area", async () => {
    const user = userEvent.setup();
    const area = { id: "area-1", projectId: project.id, directoryId: "directory-1", name: "Interface", path: "apps/ui" };
    const saveAutonomy = vi.fn(async () => ({ global, project: null, area: null, effective: {
      profile: "automatic" as const, rules: { read: "allow" as const, create: "allow" as const, edit: "allow" as const }, paths: []
    } }));
    const client = { listProjectAreas: vi.fn(async () => [area]), getAutonomy: vi.fn(async () => ({ global, project: null, area: null, effective: {
      profile: "automatic" as const, rules: { read: "allow" as const, create: "allow" as const, edit: "allow" as const }, paths: []
    } })), saveAutonomy } as unknown as ControlRoomClient;
    render(<AutonomySettings client={client} projects={[project]} providers={[]} />);
    await chooseOption(user, "Escopo da autonomia", "project-1");
    await chooseOption(user, await screen.findByRole("combobox", { name: "Área da autonomia" }), "area-1");
    expect(await screen.findByText(/Perfil herdado · Automático · projeto\/global/)).toBeInTheDocument();
    expect(screen.getByText(/Caminhos abaixo são relativos à raiz desta Área/)).toBeInTheDocument();
    await chooseOption(user, "Restrições adicionais da Área", "supervised");
    expect(within(screen.getByRole("region", { name: "Permissões efetivas" })).getAllByText("Perguntar")).toHaveLength(2);
    await user.click(screen.getByRole("button", { name: "Salvar permissões" }));
    expect(saveAutonomy).toHaveBeenCalledWith({ profile: "supervised", rules: {}, paths: [] }, "project-1", "area-1");
  });
});
