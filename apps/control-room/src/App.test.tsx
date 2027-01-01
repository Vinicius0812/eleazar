import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";

import { App } from "./App.js";
import type { AcpProvider, ControlRoomClient, ControlRoomSnapshot, Conversation, ConversationDetail, ConversationMessage, ConversationMode, ConversationSpace, ConversationSpaceSettings, ExecutionDetail, ProviderStatus } from "./services/contracts.js";
import { chooseOption, openOptions, selectValue } from "./test-utils/chooseOption.js";

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  window.location.hash = "";
  window.localStorage.clear();
  window.sessionStorage.clear();
  delete document.documentElement.dataset.theme;
  document.documentElement.style.colorScheme = "";
  vi.unstubAllGlobals();
});

describe("Padrões por finalidade", () => {
  it("navigates to settings, checks capabilities, saves a catalog model and resets only the project", async () => {
    window.location.hash = "#/settings";
    const user = userEvent.setup();
    const api = client();
    const global = { review: { provider: "claude", model: "opus" } };
    api.getPurposeDefaults = async () => ({ global, project: {} });
    api.getProviderStatuses = async () => [providerStatus("claude", { supportsToolDenial: true }), providerStatus("codex")];
    api.getProviderConfig = async () => catalog("codex", "1", ["m1", "m2"], null);
    const save = vi.spyOn(api, "savePurposeDefaults").mockImplementation(async (project) => ({ global, project }));
    render(<App client={api} />);
    await user.click(await screen.findByRole("link", { name: "Padrões por finalidade" }));
    expect(window.location.hash).toBe("#/settings/ai");
    await chooseOption(user, "Escopo dos padrões", "project-1");
    expect(await screen.findByText("Global · Claude Code · opus")).toBeInTheDocument();
    const editor = screen.getByRole("combobox", { name: "Provedor · Edição com IA" });
    expect((await openOptions(user, editor)).map((item) => item.dataset.value)).toEqual(["", "auto", "claude"]);
    await user.keyboard("{Escape}");
    await chooseOption(user, "Provedor · Revisão", "codex");
    await chooseOption(user, "Modelo · Revisão", "m2");
    vi.spyOn(window, "confirm").mockReturnValueOnce(false);
    await chooseOption(user, "Escopo dos padrões", "Global");
    expect(selectValue(screen.getByRole("combobox", { name: "Escopo dos padrões" }))).toBe("project-1");
    await user.click(screen.getByRole("button", { name: "Salvar padrões" }));
    expect(save).toHaveBeenCalledWith({ review: { provider: "codex", model: "m2" } }, "project-1");
    expect(await screen.findByText("Padrões do projeto salvos.")).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Herdar todos do global" }));
    await user.click(screen.getByRole("button", { name: "Salvar padrões" }));
    expect(save).toHaveBeenLastCalledWith({}, "project-1");
  });

  it("ignores late global answers and keeps the draft after a save error", async () => {
    window.location.hash = "#/settings/ai";
    const user = userEvent.setup();
    const api = client();
    let finish!: () => void;
    api.getPurposeDefaults = async (id) => id ? { global: {}, project: { testing: { provider: "auto", model: null } } }
      : new Promise((resolve) => { finish = () => resolve({ global: {}, project: {} }); });
    api.savePurposeDefaults = vi.fn().mockRejectedValue(new Error("Falha local"));
    render(<App client={api} />);
    await chooseOption(user, "Escopo dos padrões", "project-1");
    const picker = await screen.findByRole("combobox", { name: "Provedor · Testes" });
    await act(async () => finish());
    expect(selectValue(picker)).toBe("auto");
    await chooseOption(user, picker, "Herdar do global");
    await user.click(screen.getByRole("button", { name: "Salvar padrões" }));
    expect(await screen.findByText("Falha local")).toBeInTheDocument();
    expect(screen.getByText("Alterações não salvas")).toBeInTheDocument();
  });

  it("uses a Code model for one turn without changing the space", async () => {
    window.location.hash = "#/chat";
    const api = client();
    const user = userEvent.setup();
    api.getPurposeDefaults = async () => ({ global: { conversation: { provider: "claude", model: "opus" } }, project: {} });
    api.getConversationSpaceSettings = async () => ({ space: "code", defaultMode: "chat", model: null, activeModel: null, models: [{ id: "sonnet", name: "Sonnet" }] });
    const send = vi.spyOn(api, "sendConversationMessage");
    const save = vi.spyOn(api, "saveConversationSpaceSettings");
    render(<App client={api} />);
    await screen.findByText(/Nesta mensagem · Global · Claude Code · opus/);
    await user.click(screen.getByRole("button", { name: "Mais opções" }));
    await chooseOption(user, "Modelo desta mensagem", "Sonnet");
    await user.type(screen.getByRole("textbox", { name: "Mensagem" }), "Primeira");
    await user.click(screen.getByRole("button", { name: "Enviar" }));
    await waitFor(() => expect(send).toHaveBeenCalledWith("c1", "Primeira", "chat", { provider: "claude", model: "sonnet" }));
    expect(save).not.toHaveBeenCalled();
    await screen.findByText(/Nesta mensagem · Global · Claude Code · opus/);
  });
});

describe("Metas", () => {
  it("opens from navigation and says when the server does not have them", async () => {
    window.location.hash = "#/projects";
    const user = userEvent.setup();
    render(<App client={client()} />);
    await user.click(await screen.findByRole("link", { name: "Metas" }));
    expect(await screen.findByRole("heading", { name: "Metas", level: 1 })).toBeInTheDocument();
    expect(screen.getByText("As metas não estão disponíveis neste servidor.")).toBeInTheDocument();
    expect(window.location.hash).toBe("#/goals");
  });
});

describe("Automações", () => {
  it("opens from navigation", async () => {
    window.location.hash = "#/projects";
    const user = userEvent.setup();
    render(<App client={{ ...client(), listAutomations: async () => [] }} />);
    await user.click(await screen.findByRole("link", { name: "Automações" }));
    expect(await screen.findByRole("button", { name: "Nova automação" })).toBeInTheDocument();
    expect(window.location.hash).toBe("#/automations");
  });

  it("loads the providers when opened directly and retries a failed read on refresh", async () => {
    window.location.hash = "#/automations";
    const user = userEvent.setup();
    const api: ControlRoomClient = { ...client(), listAutomations: async () => [] };
    let fail!: (reason: Error) => void;
    const statuses = vi.spyOn(api, "getProviderStatuses")
      .mockImplementationOnce(() => new Promise((_resolve, reject) => { fail = reject; }))
      .mockResolvedValue([providerStatus("codex")]);
    render(<App client={api} />);
    await user.click(await screen.findByRole("button", { name: "Nova automação" }));
    expect(screen.getByText("Consultando os provedores…")).toBeInTheDocument();
    await act(async () => fail(new Error("Falha local")));
    expect(screen.getByText(/Não foi possível consultar os provedores: Falha local/)).toBeInTheDocument();
    expect(screen.queryByText("Consultando os provedores…")).not.toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Atualizar" }));
    await waitFor(() => expect(screen.queryByText(/Não foi possível consultar os provedores/)).not.toBeInTheDocument());
    expect(statuses).toHaveBeenCalledTimes(2);
    expect((await openOptions(user, screen.getByRole("combobox", { name: "Provedor" }))).map((item) => item.dataset.value)).toEqual(["", "auto", "codex"]);
  });
});

describe("Consumo", () => {
  it("opens from navigation with the quotas and reads again on refresh", async () => {
    window.location.hash = "#/projects";
    const user = userEvent.setup();
    const getConsumptionCenter = vi.fn(async () => { throw new Error("Falha local"); });
    const api: ControlRoomClient = { ...client(), getConsumptionCenter };
    vi.spyOn(api, "getProviderStatuses").mockResolvedValue([providerStatus("codex")]);
    render(<App client={api} />);
    await user.click(await screen.findByRole("link", { name: "Consumo" }));
    expect(await screen.findByRole("heading", { name: "Central de Consumo", level: 1 })).toBeInTheDocument();
    expect(window.location.hash).toBe("#/consumption");
    expect(await screen.findByText("Cota não informada pelo provedor.")).toBeInTheDocument();
    expect(await screen.findByText("Falha local")).toBeInTheDocument();
    const before = getConsumptionCenter.mock.calls.length;
    await user.click(screen.getByRole("button", { name: "Atualizar" }));
    await waitFor(() => expect(getConsumptionCenter.mock.calls.length).toBeGreaterThan(before));
  });
});

describe("Orquestração", () => {
  it("opens from navigation and refreshes only its own index", async () => {
    window.location.hash = "#/projects";
    const user = userEvent.setup();
    const listCoordinationIndex = vi.fn(async () => ({ items: [], more: false }));
    const api: ControlRoomClient = { ...client(), listCoordinationIndex };
    const forge = vi.spyOn(api, "refreshPullRequests");
    render(<App client={api} />);
    await user.click(await screen.findByRole("link", { name: "Orquestração" }));
    expect(await screen.findByText("Nenhuma coordenação em andamento.")).toBeInTheDocument();
    expect(window.location.hash).toBe("#/orchestration");
    const before = listCoordinationIndex.mock.calls.length;
    await user.click(screen.getByRole("button", { name: "Atualizar" }));
    await waitFor(() => expect(listCoordinationIndex.mock.calls.length).toBeGreaterThan(before));
    expect(forge).not.toHaveBeenCalled();
  });
});

describe("Central Git", () => {
  it("opens from navigation without a task, fetches diffs on demand and refreshes", async () => {
    window.location.hash = "#/projects";
    const user = userEvent.setup();
    const api = client();
    const snapshot = await api.getSnapshot();
    snapshot.tasks = [];
    const history = vi.spyOn(api, "getProjectGitHistory").mockResolvedValueOnce({ branch: "feature", commits: [
      { hash: "abc12345".repeat(5), subject: "Primeiro commit", author: "Ana", date: "2026-01-01T12:00:00Z" },
    ] });
    api.getProjectChanges = async () => ({ root: explorerRoot, changes: [
      { path: "README.md", previousPath: null, kind: "modified", additions: 1, deletions: 1 },
    ], warnings: [] });
    const forge = vi.spyOn(api, "refreshPullRequests");
    const file = vi.spyOn(api, "getProjectFile").mockImplementation(api.getTaskFile);
    render(<App client={api} />);
    await user.click(await screen.findByRole("link", { name: "Central Git" }));
    expect(await screen.findByText("Primeiro commit")).toBeInTheDocument();
    expect(window.location.hash).toBe("#/git");
    expect(screen.getByText("feature")).toBeInTheDocument();
    expect(history).toHaveBeenCalledWith("project-1", "directory-1");
    expect(file).not.toHaveBeenCalled();
    await user.click(screen.getByRole("button", { name: /README.md/ }));
    expect(await screen.findByRole("region", { name: "Diff do arquivo" })).toHaveTextContent("novo");
    expect(file).toHaveBeenCalledWith("project-1", "directory-1", "README.md");
    api.getProjectChanges = async () => ({ root: explorerRoot, changes: [], warnings: ["Leitura incompleta"] });
    await user.click(screen.getByRole("button", { name: "Atualizar" }));
    expect(await screen.findByText("Ainda não há commits nesta pasta.")).toBeInTheDocument();
    expect(screen.getByText("Leitura incompleta")).toBeInTheDocument();
    expect(screen.queryByText("Nenhuma alteração local encontrada.")).toBeNull();
    expect(forge).not.toHaveBeenCalled();
    expect(screen.queryByRole("region", { name: "Diff do arquivo" })).toBeNull();
  });

  it("ignores late history, preserves changes on errors and skips non-Git folders", async () => {
    window.location.hash = "#/git";
    const user = userEvent.setup();
    const api = client();
    const project = (await api.getSnapshot()).projects[0]!;
    const first = project.directories[0]!;
    project.directories.push({ ...first, id: "second", name: "API" }, { ...first, id: "third", name: "Docs", isGitRepository: false });
    let resolve!: (value: { branch: string; commits: [] }) => void;
    const history = vi.spyOn(api, "getProjectGitHistory").mockImplementationOnce(() => new Promise((done) => { resolve = done; }))
      .mockRejectedValueOnce(new Error("offline"));
    render(<App client={api} />);
    await chooseOption(user, "Pasta", "second");
    expect(await screen.findByText(/Não foi possível consultar o histórico/)).toBeInTheDocument();
    expect(screen.getByText("Nenhuma alteração local encontrada.")).toBeInTheDocument();
    await act(async () => resolve({ branch: "antiga", commits: [] }));
    expect(screen.queryByText("antiga")).toBeNull();
    await chooseOption(user, "Pasta", "third");
    expect(screen.getByText("Esta pasta não é um repositório Git.")).toBeInTheDocument();
    expect(history).toHaveBeenCalledTimes(2);
  });
});

describe("File explorer", () => {
  it("opens from the task and shows the diff of a changed file", async () => {
    window.location.hash = "#/tasks/task-1/conversation";
    const user = userEvent.setup();
    render(<App client={client()} />);
    expect(await screen.findByRole("heading", { name: "Sua solicitação" })).toBeInTheDocument();
    // One way in: the Arquivos tab (no separate "Explorar arquivos" or run-details buttons on the task).
    expect(screen.queryByRole("link", { name: "Explorar arquivos" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /Ver detalhes da execução/ })).not.toBeInTheDocument();
    await user.click(within(screen.getByRole("navigation", { name: "Seções da tarefa" })).getByRole("link", { name: /Arquivos/ }));
    expect(window.location.hash).toBe("#/tasks/task-1/files");
    await user.click(await screen.findByRole("button", { name: /README\.md/ }));
    const diff = await screen.findByRole("region", { name: "Diff do arquivo" });
    expect(within(diff).getByText("velho")).toBeInTheDocument();
    expect(within(diff).getByText("novo")).toBeInTheDocument();
    expect(window.location.hash).toBe("#/tasks/task-1/files?directory=directory-1&path=README.md");
    await user.click(screen.getByRole("button", { name: /Conteúdo/ }));
    expect(await screen.findByRole("region", { name: "Conteúdo do arquivo" })).toHaveTextContent("novo");
    await user.click(screen.getByRole("button", { name: /Voltar à tarefa/ }));
    expect(window.location.hash).toBe("#/tasks/task-1");
  });
});

describe("Task tabs", () => {
  it("opens a completed task in Resultado and moves between its tabs", async () => {
    window.location.hash = "#/tasks/task-1";
    const user = userEvent.setup();
    render(<App client={client()} />);
    const tabs = within(await screen.findByRole("navigation", { name: "Seções da tarefa" }));
    expect(tabs.getByRole("link", { name: "Resultado" })).toHaveAttribute("aria-current", "page");
    await user.click(tabs.getByRole("link", { name: /Entregar/ }));
    expect(window.location.hash).toBe("#/tasks/task-1/publish");
    expect(await screen.findByText("Nada para entregar por aqui")).toBeInTheDocument();
    expect(within(screen.getByRole("navigation", { name: "Você está em" })).getByText("Entregar")).toHaveAttribute("aria-current", "location");
    await user.click(within(screen.getByRole("navigation", { name: "Seções da tarefa" })).getByRole("link", { name: /Arquivos/ }));
    expect(window.location.hash).toBe("#/tasks/task-1/files");
    expect(await screen.findByRole("button", { name: /README\.md/ })).toBeInTheDocument();
    await user.click(within(screen.getByRole("navigation", { name: "Seções da tarefa" })).getByRole("link", { name: /Conversa/ }));
    expect(window.location.hash).toBe("#/tasks/task-1/conversation");
    expect(await screen.findByRole("heading", { name: "Sua solicitação" })).toBeInTheDocument();
  });
});

describe("Task result", () => {
  it("reports verifiable delivery and opens the first diff in one click", async () => {
    window.location.hash = "#/tasks/task-1";
    const user = userEvent.setup();
    const controlled = client();
    const send = vi.spyOn(controlled, "requestTaskAction");
    render(<App client={controlled} />);
    expect(await screen.findByRole("heading", { name: "Resultado da tarefa" })).toBeInTheDocument();
    expect(screen.getByText(/Nenhum envio registrado/)).toHaveTextContent("não confirma se algo já foi publicado");
    expect(screen.getByText(/não tem resultado de testes confirmado/)).toBeInTheDocument();
    await user.click(await screen.findByRole("link", { name: "Revisar alterações" }));
    expect(await screen.findByRole("region", { name: "Diff do arquivo" })).toHaveTextContent("novo");
    expect(send).not.toHaveBeenCalled();
  });

  it.each([
    ["empty", "Nenhuma alteração detectada nos arquivos do escopo."],
    ["error", "Não foi possível conferir todas as alterações."],
    ["no-git", "Não há comparação automática nas pastas sem Git."],
  ] as const)("distinguishes diff state %s", async (mode, expected) => {
    window.location.hash = "#/tasks/task-1";
    const controlled = client();
    if (mode === "empty") vi.spyOn(controlled, "getTaskChanges").mockResolvedValue({ root: explorerRoot, changes: [], warnings: [] });
    if (mode === "error") vi.spyOn(controlled, "getTaskChanges").mockRejectedValue(new Error("Falha de leitura"));
    if (mode === "no-git") vi.spyOn(controlled, "getTaskFileRoots").mockResolvedValue([{ ...explorerRoot, isGitRepository: false }]);
    render(<App client={controlled} />);
    expect(await screen.findByText(expected)).toBeInTheDocument();
    expect(screen.queryByRole("link", { name: "Revisar alterações" })).not.toBeInTheDocument();
  });

  it("keeps an active task in its conversation", async () => {
    window.location.hash = "#/tasks/task-1";
    const controlled = client();
    const snapshot = await controlled.getSnapshot();
    vi.spyOn(controlled, "getSnapshot").mockResolvedValue({ ...snapshot, tasks: [{ ...snapshot.tasks[0]!, status: "running" }] });
    render(<App client={controlled} />);
    expect(await screen.findByRole("heading", { name: "Sua solicitação" })).toBeInTheDocument();
    expect(screen.queryByRole("heading", { name: "Resultado da tarefa" })).not.toBeInTheDocument();
  });

  it("opens the existing delivery review without sending anything", async () => {
    window.location.hash = "#/tasks/task-1";
    const user = userEvent.setup();
    const controlled = client();
    const getSnapshot = await controlled.getSnapshot();
    vi.spyOn(controlled, "getSnapshot").mockResolvedValue({ ...getSnapshot, tasks: [{ ...getSnapshot.tasks[0]!, usesWorktree: true, branch: "eleazar/review" }] });
    controlled.getWorktreeCommitFiles = async () => [{ directoryId: "directory-1", directoryName: "API", files: ["README.md"] }];
    vi.spyOn(controlled, "suggestCommit").mockResolvedValue({ provider: "fake", draft: { type: "fix", scope: "", summary: "revisa entrega", details: [] } });
    const send = vi.spyOn(controlled, "requestTaskAction");
    render(<App client={controlled} />);
    await user.click(await screen.findByRole("link", { name: "Preparar entrega" }));
    expect(await screen.findByRole("heading", { name: "Entregar" })).toBeInTheDocument();
    await waitFor(() => expect(screen.getByLabelText("Título")).toHaveValue("🐛 fix: revisa entrega"));
    expect(send).not.toHaveBeenCalled();
  });
});

describe("Needs you", () => {
  it("lists what waits on the operator and counts it in the menu", async () => {
    window.location.hash = "#/inbox";
    const controlled = client();
    const snapshot = await controlled.getSnapshot();
    vi.spyOn(controlled, "getSnapshot").mockResolvedValue({ ...snapshot, tasks: [{ ...snapshot.tasks[0]!, status: "failed" }], runs: [{ ...snapshot.runs[0]!, status: "failed" }] });
    render(<App client={controlled} />);
    const list = within(await screen.findByRole("list", { name: "Itens que precisam de você" }));
    expect(list.getByText("Resultado")).toBeInTheDocument();
    expect(list.getByRole("link", { name: "Ver motivo: Resultado" })).toHaveAttribute("href", "#/tasks/task-1");
    expect(screen.getByRole("link", { name: "Precisa de você" })).toHaveTextContent("1");
  });
});

describe("Keyboard shortcuts", () => {
  it("goes to a screen with G then a key and lists the shortcuts with ?", async () => {
    window.location.hash = "#/tasks";
    const user = userEvent.setup();
    render(<App client={client()} />);
    await screen.findByRole("heading", { name: "Fila de tarefas", level: 1 });
    await user.keyboard("gc");
    await waitFor(() => expect(window.location.hash).toBe("#/chat"));
    await user.keyboard("gi");
    await waitFor(() => expect(window.location.hash).toBe("#/inbox"));
    await user.keyboard("?");
    const dialog = within(await screen.findByRole("dialog", { name: "Atalhos de teclado" }));
    expect(dialog.getByText("Ir para Precisa de você")).toBeInTheDocument();
    await user.click(dialog.getByRole("button", { name: "Entendi" }));
    window.location.hash = "#/tasks/task-1";
    await screen.findByRole("heading", { name: "Resultado da tarefa" });
    await user.keyboard("1");
    await screen.findByRole("heading", { name: "Sua solicitação" });
    await user.keyboard("3");
    await waitFor(() => expect(window.location.hash).toBe("#/tasks/task-1/publish"));
  });
});

describe("Agent comparison", () => {
  it("starts two agents from the composer and shows both diffs side by side", async () => {
    window.location.hash = "#/tasks/new";
    const controlled = client();
    const snapshot = await controlled.getSnapshot();
    const attempt = (id: string, provider: string) => ({ task: { ...snapshot.tasks[0]!, id, title: `Corrigir · ${provider}`, comparisonId: "cmp", status: "completed" as const }, run: { ...snapshot.runs[0]!, id: `run-${id}`, taskId: id, provider, summary: `Feito pelo ${provider}` } });
    const a = attempt("a", "codex"); const b = attempt("b", "claude");
    const startComparison = vi.spyOn(controlled, "startComparison").mockImplementation(async () => {
      vi.spyOn(controlled, "getSnapshot").mockResolvedValue({ ...snapshot, tasks: [a.task, b.task], runs: [a.run, b.run] });
      return { comparisonId: "cmp", tasks: [a.task, b.task], errors: [] };
    });
    vi.spyOn(controlled, "getTaskFile").mockImplementation(async (taskId, _directory, path) => ({ root: explorerRoot, path, exists: true, size: 4, binary: false, content: "x", tooLarge: false, change: null,
      diff: `@@ -1 +1 @@
-velho
+versao-${taskId}
`, diffTruncated: false, revision: null, editUnavailable: null }));
    const choose = vi.spyOn(controlled, "chooseComparisonAttempt").mockResolvedValue([]);
    const user = userEvent.setup();
    render(<App client={controlled} />);
    await user.type(await screen.findByLabelText("Solicitação"), "Corrigir o login");
    await user.click(screen.getByText("Tipo, prioridade e pastas"));
    await user.click(await screen.findByLabelText(/Rodar com dois provedores/));
    await chooseOption(user, screen.getByLabelText("Segundo provedor"), "claude");
    await user.click(screen.getByRole("button", { name: /Criar e comparar/ }));
    expect(startComparison).toHaveBeenCalledWith(expect.objectContaining({ prompt: "Corrigir o login", directoryIds: ["directory-1"] }), ["codex", "claude"]);
    await waitFor(() => expect(window.location.hash).toBe("#/comparisons/cmp"));
    expect(await screen.findByText("Feito pelo claude")).toBeInTheDocument();
    await user.click(await screen.findByRole("button", { name: "README.md" }));
    const diffs = within(await screen.findByRole("group", { name: "Diffs de README.md" }));
    expect(await diffs.findByText("versao-a")).toBeInTheDocument();
    expect(diffs.getByText("versao-b")).toBeInTheDocument();
    await user.click(within(screen.getByRole("article", { name: "Versão Corrigir · codex" })).getByRole("button", { name: /Ficar com esta versão/ }));
    expect(choose).toHaveBeenCalledWith("cmp", "a");
    await waitFor(() => expect(window.location.hash).toBe("#/tasks/a"));
  });
});

describe("Resume", () => {
  it("resumes an interrupted turn with the same agent", async () => {
    window.location.hash = "#/tasks/task-1";
    const controlled = client();
    const snapshot = await controlled.getSnapshot();
    vi.spyOn(controlled, "getSnapshot").mockResolvedValue({ ...snapshot, tasks: [{ ...snapshot.tasks[0]!, status: "failed" }], runs: [{ ...snapshot.runs[0]!, status: "failed", summary: "Host local reiniciado; execucao interrompida." }] });
    const resume = vi.spyOn(controlled, "resumeTask").mockResolvedValue(snapshot.tasks[0]!);
    const user = userEvent.setup();
    render(<App client={controlled} />);
    await user.click(await screen.findByRole("button", { name: "Tentar de novo" }));
    expect(resume).toHaveBeenCalledWith("task-1");
    expect(await screen.findByText("Nova rodada solicitada. Acompanhe o andamento da tarefa.")).toBeInTheDocument();
    // Re-queueing is still there, behind "Mais", and sending a message is not the main action.
    expect(screen.getByRole("button", { name: "Enviar" })).toHaveClass("secondary");
    await user.click(screen.getByText("Mais"));
    expect(screen.getByRole("button", { name: /Reenfileirar sem executar/ })).toBeInTheDocument();
  });
});

describe("Chat", () => {
  const proposal = (over: Partial<import("./services/contracts.js").TaskProposal> = {}) => ({ id: "p1", projectId: "project-1", targetDirectoryId: "directory-1", directoryIds: ["directory-1"], title: "Corrigir login", prompt: "Corrija o login.", agent: "claude", status: "proposed" as const, taskId: null, ...over });
  const answer = (over: Partial<ConversationMessage>): ConversationMessage => ({ id: "a1", conversationId: "c1", role: "assistant", mode: "coordinator", kind: "text", content: "", proposals: [], status: "done", error: null, createdAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-01-01T00:00:00.000Z", ...over });
  const detail = (messages: ConversationMessage[]): ConversationDetail => ({ conversation: { id: "c1", title: "Login", space: "code", projectId: null, createdAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-01-01T00:00:00.000Z" }, messages, active: false, lastEventId: "c1:4" });

  it("keeps one model picker and one Code mode control in the composer", async () => {
    const controlled = client();
    vi.spyOn(controlled, "getConversationSpaceSettings").mockResolvedValue({
      space: "code", defaultMode: "coordinator", model: null, activeModel: null,
      models: [{ id: "sonnet", name: "Sonnet" }, { id: "sonnet", name: "Sonnet" }],
    });
    const save = vi.spyOn(controlled, "saveConversationSpaceSettings");
    const user = userEvent.setup();
    render(<App client={controlled} />);
    expect(screen.queryByRole("combobox", { name: "Modelo do Code" })).not.toBeInTheDocument();
    await user.click(await screen.findByRole("button", { name: "Mais opções" }));
    const picker = await screen.findByRole("combobox", { name: "Modelo do Code" });
    const composer = screen.getByRole("textbox", { name: "Mensagem" }).closest("form");
    expect(composer).toContainElement(picker);
    expect(composer).toContainElement(screen.getByRole("combobox", { name: "Modo da mensagem" }));
    expect(screen.queryByLabelText("Modo padrão do Code")).not.toBeInTheDocument();
    expect(screen.getAllByRole("combobox", { name: "Modo da mensagem" })).toHaveLength(1);
    await chooseOption(user, "Modo da mensagem", "Perguntar sobre o projeto");
    expect(screen.getByRole("combobox", { name: "Modo da mensagem" })).toHaveTextContent("Perguntar");
    expect(save).not.toHaveBeenCalled();
    await user.click(screen.getByRole("button", { name: "Mais opções" }));
    await chooseOption(user, "Modelo do Code", "Sonnet");
    expect(save).toHaveBeenCalledWith("code", { model: "sonnet" });
    expect(screen.getByRole("combobox", { name: "Modo da mensagem" })).toHaveTextContent("Perguntar");
  });

  it("restores the saved read-only mode while the model catalog is loading", async () => {
    const controlled = client();
    vi.spyOn(controlled, "getConversationSpaceSettings").mockImplementation(async (_space, discover) =>
      discover ? new Promise<ConversationSpaceSettings>(() => undefined)
        : { space: "code", defaultMode: "chat", model: null, activeModel: null, models: [] });
    const send = vi.spyOn(controlled, "sendConversationMessage");
    const user = userEvent.setup();
    render(<App client={controlled} />);
    const message = await screen.findByRole("textbox", { name: "Mensagem" });
    await waitFor(() => expect(screen.getByRole("combobox", { name: "Modo da mensagem" })).toHaveTextContent("Perguntar"));
    await user.click(screen.getByRole("button", { name: "Mais opções" }));
    expect(screen.getByRole("combobox", { name: "Modelo do Code" })).toBeDisabled();
    await user.type(message, "Onde fica o login?");
    await user.click(screen.getByRole("button", { name: "Enviar" }));
    await waitFor(() => expect(send).toHaveBeenCalledWith("c1", "Onde fica o login?", "chat"));
  });

  it("sends to the coordinator by default and offers an explicit read-only mode", async () => {
    const controlled = client();
    const send = vi.spyOn(controlled, "sendConversationMessage");
    const user = userEvent.setup();
    render(<App client={controlled} />);
    await user.type(await screen.findByRole("textbox", { name: "Mensagem" }), "Corrija o login");
    await user.click(screen.getByRole("button", { name: "Enviar" }));
    await waitFor(() => expect(send).toHaveBeenCalledWith("c1", "Corrija o login", "coordinator"));
    await waitFor(() => expect(window.location.hash).toBe("#/chat/c1"));
    expect(await screen.findByText("Sem propostas.")).toBeInTheDocument();
    const toggle = screen.getByRole("combobox", { name: "Modo da mensagem" });
    expect(toggle).toHaveTextContent("Propor");
    await chooseOption(user, toggle, "Perguntar sobre o projeto");
    expect(toggle).toHaveTextContent("Perguntar");
    expect(screen.getByText(/^Só leitura/)).toBeInTheDocument();
    await user.type(screen.getByRole("textbox", { name: "Mensagem" }), "Onde fica o login?{Control>}{Enter}{/Control}");
    await waitFor(() => expect(send).toHaveBeenLastCalledWith("c1", "Onde fica o login?", "chat"));
  });

  it("switches spaces, keeps their drafts separate and sends general messages only in Chat", async () => {
    const controlled = client();
    const code = await controlled.createConversation({ title: "Conversa de código" });
    const create = vi.spyOn(controlled, "createConversation");
    const send = vi.spyOn(controlled, "sendConversationMessage");
    const save = vi.spyOn(controlled, "saveConversationSpaceSettings");
    const user = userEvent.setup();
    render(<App client={controlled} />);
    await user.type(await screen.findByRole("textbox", { name: "Mensagem" }), "Rascunho Code");
    await user.click(screen.getByRole("button", { name: "Chat" }));
    await user.click(screen.getByRole("button", { name: "Mais opções" }));
    const picker = await screen.findByRole("combobox", { name: "Modelo do Chat" });
    expect(screen.getByRole("textbox", { name: "Mensagem" }).closest("form")).toContainElement(picker);
    await waitFor(() => expect(picker).toHaveTextContent("Haiku"));
    await chooseOption(user, picker, "Haiku 4.5");
    expect(save).toHaveBeenCalledWith("chat", { model: "haiku-4-5" });
    await waitFor(() => expect(picker).toHaveTextContent("Haiku 4.5"));
    expect(screen.queryByRole("combobox", { name: "Modo da mensagem" })).not.toBeInTheDocument();
    expect(document.querySelector(`a[href="#/chat/${code.id}"]`)).toBeNull();
    const textbox = screen.getByRole("textbox", { name: "Mensagem" });
    expect(textbox).toHaveValue("");
    await user.type(textbox, "Olá");
    await user.click(screen.getByRole("button", { name: "Enviar" }));
    await waitFor(() => expect(send).toHaveBeenCalledWith("c2", "Olá", "general"));
    expect(create).toHaveBeenCalledWith({ space: "chat" });
    expect(await screen.findByText("Resposta da conversa.")).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Code" }));
    await waitFor(() => expect(screen.getByRole("textbox", { name: "Mensagem" })).toHaveValue("Rascunho Code"));
    expect(screen.getByRole("combobox", { name: "Modo da mensagem" })).toHaveTextContent("Propor");
  });

  it("pastes images locally, keeps the draft after an upload error, and retries without creating a second chat", async () => {
    const controlled = client();
    const create = vi.spyOn(controlled, "createConversation");
    const send = vi.spyOn(controlled, "sendConversationMessage").mockRejectedValueOnce(new Error("Image upload failed."));
    const user = userEvent.setup();
    render(<App client={controlled} />);
    const textbox = await screen.findByRole("textbox", { name: "Mensagem" });
    const file = new File([new Uint8Array([137, 80, 78, 71])], "print.png", { type: "image/png" });
    await user.type(textbox, "Veja a tela");
    (textbox as HTMLTextAreaElement).setSelectionRange(4, 4);
    fireEvent.paste(textbox, { clipboardData: { files: [file] } });
    expect((textbox as HTMLTextAreaElement).selectionStart).toBe(4);
    const preview = screen.getByRole("list", { name: "Imagens para enviar" });
    expect(within(preview).getByRole("button", { name: "Remover print.png" })).toBeInTheDocument();
    expect(send).not.toHaveBeenCalled();
    await user.click(screen.getByRole("button", { name: "Enviar" }));
    expect(await screen.findByText("Image upload failed.")).toBeInTheDocument();
    expect(textbox).toHaveValue("Veja a tela");
    expect(preview).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Enviar" }));
    await waitFor(() => expect(send).toHaveBeenCalledTimes(2));
    expect(create).toHaveBeenCalledTimes(1);
    expect(send).toHaveBeenLastCalledWith("c1", "Veja a tela", "coordinator", { images: [{ name: "print.png", mimeType: "image/png", data: "iVBORw==" }] });
    await waitFor(() => expect(window.location.hash).toBe("#/chat/c1"));
  });

  it("keeps proposal images unchecked and requires an explicit recipient before forwarding", async () => {
    window.location.hash = "#/chat/c1";
    const controlled = client();
    const snapshot = await controlled.getSnapshot();
    const p = proposal({ attachments: [{ id: "print-1", name: "print.png", mimeType: "image/png", size: 42 }] });
    vi.spyOn(controlled, "getConversation").mockResolvedValue(detail([answer({ kind: "proposals", proposals: [p] })]));
    vi.spyOn(controlled, "getProviderStatuses").mockResolvedValue([providerStatus("claude", { available: true })]);
    const execute = vi.spyOn(controlled, "executeProposal").mockResolvedValue({ message: answer({}), task: snapshot.tasks[0]! });
    const user = userEvent.setup();
    render(<App client={controlled} />);
    const card = await screen.findByRole("group", { name: "Proposta: Corrigir login" });
    const check = within(card).getByRole("checkbox", { name: "print.png" });
    const run = within(card).getByRole("button", { name: "Executar" });
    expect(check).not.toBeChecked();
    expect(run).toBeEnabled();
    await user.click(check);
    expect(run).toBeDisabled();
    await chooseOption(user, within(card).getByLabelText("Provedor que receberá as imagens"), "claude");
    await user.click(run);
    expect(execute).toHaveBeenCalledWith("c1", p.id, { imageIds: ["print-1"], provider: "claude" });
  });

  it("runs a proposal with Executar and streams the card into the task it became", async () => {
    window.location.hash = "#/chat/c1";
    const controlled = client();
    const snapshot = await controlled.getSnapshot();
    let emit: (event: import("./services/contracts.js").ConversationEvent) => void = () => undefined;
    vi.spyOn(controlled, "getConversation").mockResolvedValue(detail([answer({ kind: "proposals", content: "Uma tarefa.", proposals: [proposal()] })]));
    vi.spyOn(controlled, "streamConversationEvents").mockImplementation((_id, options) => { emit = options.onEvent; return new Promise<void>((resolve) => options.signal.addEventListener("abort", () => resolve())); });
    const running = { ...snapshot.tasks[0]!, id: "task-new", title: "Corrigir login", status: "running" as const, dispatchLease: "lease" };
    const execute = vi.spyOn(controlled, "executeProposal").mockImplementation(async () => {
      vi.spyOn(controlled, "getSnapshot").mockResolvedValue({ ...snapshot, tasks: [...snapshot.tasks, running], runs: [{ ...snapshot.runs[0]!, id: "run-new", taskId: "task-new", status: "running", finishedAt: null }, ...snapshot.runs] });
      return { message: answer({}), task: running };
    });
    vi.spyOn(controlled, "getExecutionDetail").mockImplementation(async () => ({ execution: { ...snapshot.runs[0]!, id: "run-new", taskId: "task-new", status: "running" }, task: running, project: snapshot.projects[0]!, logs: [], files: [], history: [],
      permissions: [{ id: "perm-1", executionId: "run-new", toolCallId: "t", title: "Executar npm test", toolKind: "execute", toolName: "shell", locations: [], requiresElevation: false, options: [{ id: "ok", name: "Permitir uma vez", kind: "allow_once" }], status: "pending", selectedOptionId: null, createdAt: "2026-01-01T00:00:00.000Z", resolvedAt: null }] }));
    const respond = vi.spyOn(controlled, "respondPermission");
    const user = userEvent.setup();
    render(<App client={controlled} />);
    const card = within(await screen.findByRole("group", { name: "Proposta: Corrigir login" }));
    expect(card.getByText("Claude Code")).toBeInTheDocument();
    await user.click(card.getByRole("button", { name: "Executar" }));
    expect(execute).toHaveBeenCalledWith("c1", "p1");
    await act(async () => emit({ conversationId: "c1", sequence: 5, id: "c1:5", kind: "updated", payload: { message: answer({ kind: "proposals", content: "Uma tarefa.", proposals: [proposal({ status: "executed", taskId: "task-new" })] }) }, createdAt: "2026-01-01T00:00:00.000Z" }));
    const live = within(await screen.findByRole("group", { name: "Proposta: Corrigir login" }));
    expect(await live.findByRole("link", { name: /Abrir tarefa/ })).toHaveAttribute("href", "#/tasks/task-new");
    expect(live.getByText("Trabalhando", { selector: ".status" })).toBeInTheDocument();
    await user.click(await live.findByRole("button", { name: "Permitir uma vez" }));
    expect(respond).toHaveBeenCalledWith("run-new", "perm-1", "ok");
  });

  it("refreshes the task list when the chat links a task missing from the snapshot", async () => {
    window.location.hash = "#/chat/c1";
    const controlled = client();
    const snapshot = await controlled.getSnapshot();
    const task = { ...snapshot.tasks[0]!, id: "proposal-task", title: "Tarefa da proposta", status: "queued" as const };
    const getSnapshot = vi.spyOn(controlled, "getSnapshot")
      .mockResolvedValueOnce(snapshot)
      .mockResolvedValue({ ...snapshot, tasks: [task, ...snapshot.tasks] });
    vi.spyOn(controlled, "getConversation").mockResolvedValue(detail([answer({
      kind: "proposals", proposals: [proposal({ status: "executed", taskId: task.id })],
    })]));
    const user = userEvent.setup();
    render(<App client={controlled} />);
    const sidebar = await screen.findByRole("navigation", { name: "Projetos e tarefas" });
    const projectToggle = within(sidebar).getByRole("button", { name: "Expandir Projeto" });
    expect(projectToggle).toHaveAttribute("aria-expanded", "false");
    await user.click(projectToggle);
    expect(await within(sidebar).findByRole("link", { name: task.title })).toHaveAttribute("href", "#/tasks/proposal-task");
    expect(getSnapshot).toHaveBeenCalledTimes(2);
    await user.click(screen.getByRole("link", { name: /Abrir tarefa/ }));
    expect(await screen.findByRole("heading", { name: task.title })).toBeInTheDocument();
  });

  it("rechecks a missing task route against the API before showing not found", async () => {
    window.location.hash = "#/tasks/proposal-task";
    const controlled = client();
    const snapshot = await controlled.getSnapshot();
    const task = { ...snapshot.tasks[0]!, id: "proposal-task", title: "Tarefa da proposta" };
    vi.spyOn(controlled, "getSnapshot")
      .mockResolvedValueOnce(snapshot)
      .mockResolvedValue({ ...snapshot, tasks: [task, ...snapshot.tasks] });
    render(<App client={controlled} />);
    expect(await screen.findByRole("heading", { name: task.title })).toBeInTheDocument();
  });

  it("shows a creation error and keeps the proposal available", async () => {
    window.location.hash = "#/chat/c1";
    const controlled = client();
    vi.spyOn(controlled, "getConversation").mockResolvedValue(detail([answer({ kind: "proposals", proposals: [proposal()] })]));
    vi.spyOn(controlled, "executeProposal").mockRejectedValue(new Error("Pasta inválida."));
    const user = userEvent.setup();
    render(<App client={controlled} />);
    const card = within(await screen.findByRole("group", { name: "Proposta: Corrigir login" }));
    await user.click(card.getByRole("button", { name: "Executar" }));
    expect(await screen.findByText("Pasta inválida.")).toBeInTheDocument();
    expect(card.getByRole("button", { name: "Executar" })).toBeEnabled();
    expect(card.queryByRole("link", { name: /Abrir tarefa/ })).toBeNull();
  });

  it("opens Ajustar in the detailed form and ties the task it creates to the card", async () => {
    window.location.hash = "#/chat/c1";
    const controlled = client();
    vi.spyOn(controlled, "getConversation").mockResolvedValue(detail([answer({ kind: "proposals", proposals: [proposal()] })]));
    const create = vi.spyOn(controlled, "createTask");
    const link = vi.spyOn(controlled, "linkProposal").mockResolvedValue(answer({}));
    const user = userEvent.setup();
    render(<App client={controlled} />);
    await user.click(within(await screen.findByRole("group", { name: "Proposta: Corrigir login" })).getByRole("button", { name: "Ajustar" }));
    await waitFor(() => expect(window.location.hash).toBe("#/tasks/new"));
    expect(await screen.findByLabelText("Solicitação")).toHaveValue("Corrija o login.");
    expect(screen.getByLabelText("Título")).toHaveValue("Corrigir login");
    expect(selectValue(screen.getByRole("combobox", { name: "Provedor que executa" }))).toBe("claude");
    await user.click(screen.getByRole("button", { name: /Criar e executar/ }));
    await waitFor(() => expect(link).toHaveBeenCalledWith("c1", "p1", "task-1"));
    expect(create).toHaveBeenCalledWith(expect.objectContaining({ prompt: "Corrija o login.", title: "Corrigir login" }), { provider: "claude" });
  });

  it("offers to take a request the read-only chat cannot do to the coordinator", async () => {
    window.location.hash = "#/chat/c1";
    const controlled = client();
    vi.spyOn(controlled, "getConversation").mockResolvedValue(detail([answer({ mode: "chat", kind: "redirect", content: "Isso pede comandos." })]));
    const redirect = vi.spyOn(controlled, "redirectConversation").mockResolvedValue({ user: answer({ id: "u2", role: "user" }), assistant: answer({ id: "a2", status: "streaming" }) });
    const user = userEvent.setup();
    render(<App client={controlled} />);
    const card = within(await screen.findByRole("group", { name: "Levar ao coordenador" }));
    await user.click(card.getByRole("button", { name: /Levar ao coordenador/ }));
    expect(redirect).toHaveBeenCalledWith("c1", "a1");
  });
});

describe("One main action per state", () => {
  it("runs a failed task again when its last round never reached an agent", async () => {
    window.location.hash = "#/tasks/task-1";
    const controlled = client();
    const snapshot = await controlled.getSnapshot();
    vi.spyOn(controlled, "getSnapshot").mockResolvedValue({ ...snapshot, tasks: [{ ...snapshot.tasks[0]!, status: "failed" }], runs: [{ ...snapshot.runs[0]!, provider: null, status: "failed", summary: "Nenhum provedor." }] });
    const retry = vi.spyOn(controlled, "retryTask");
    const execute = vi.spyOn(controlled, "executeTask");
    const resume = vi.spyOn(controlled, "resumeTask");
    const user = userEvent.setup();
    render(<App client={controlled} />);
    await user.click(await screen.findByRole("button", { name: "Tentar de novo" }));
    await waitFor(() => expect(execute).toHaveBeenCalledWith("task-1"));
    expect(retry).toHaveBeenCalledWith("task-1");
    expect(resume).not.toHaveBeenCalled();
  });

  it("keeps the new message in the conversation of a finished task and the related task under Mais", async () => {
    window.location.hash = "#/tasks/task-1/conversation";
    const user = userEvent.setup();
    render(<App client={client()} />);
    await screen.findByLabelText("Nova mensagem para o agente");
    expect(screen.getByRole("button", { name: "Enviar" })).toHaveClass("primary");
    const menu = screen.getByRole("button", { name: /Criar tarefa relacionada/ }).closest("details")!;
    expect(menu).toHaveClass("more-menu");
    expect(menu).not.toHaveAttribute("open");
    await user.click(screen.getByText("Mais"));
    expect(menu).toHaveAttribute("open");
  });
});

describe("Task templates", () => {
  it("starts a task from a saved template and saves the current request as a new one", async () => {
    window.location.hash = "#/tasks/new";
    const controlled = client();
    const saved = { id: "tpl-1", name: "Revisar PR", title: "Revisão do PR", prompt: "Revise o PR aberto.", kind: "review", priority: "high" as const, projectId: "project-1", createdAt: "2026-01-01T00:00:00.000Z" };
    vi.spyOn(controlled, "listTemplates").mockResolvedValue([saved]);
    const createTask = vi.spyOn(controlled, "createTask");
    const createTemplate = vi.spyOn(controlled, "createTemplate");
    const user = userEvent.setup();
    render(<App client={controlled} />);
    await chooseOption(user, await screen.findByLabelText("Começar de um modelo"), "tpl-1");
    expect(screen.getByLabelText("Solicitação")).toHaveValue("Revise o PR aberto.");
    expect(screen.getByLabelText("Título")).toHaveValue("Revisão do PR");
    await user.click(screen.getByRole("button", { name: /Salvar como modelo/ }));
    const name = screen.getByLabelText("Nome do modelo");
    await user.clear(name);
    await user.type(name, "Outro modelo");
    await user.click(screen.getByRole("button", { name: "Salvar modelo" }));
    expect(createTemplate).toHaveBeenCalledWith({ name: "Outro modelo", prompt: "Revise o PR aberto.", title: "Revisão do PR", kind: "review", priority: "high", projectId: "project-1" });
    await user.click(screen.getByRole("button", { name: /Criar e executar/ }));
    expect(createTask).toHaveBeenCalledWith(expect.objectContaining({ prompt: "Revise o PR aberto.", title: "Revisão do PR", kind: "review", priority: "high" }), {});
  });
});

describe("Create and execute", () => {
  it("creates and starts the task in one step with the chosen agent and model", async () => {
    window.location.hash = "#/tasks/new";
    const controlled = client();
    const snapshot = await controlled.getSnapshot();
    const created = { ...snapshot.tasks[0]!, id: "task-run", status: "running" as const };
    const createTask = vi.spyOn(controlled, "createTask").mockImplementation(async () => {
      vi.spyOn(controlled, "getSnapshot").mockResolvedValue({ ...snapshot, tasks: [...snapshot.tasks, created] });
      return created;
    });
    vi.spyOn(controlled, "getProviderConfig").mockResolvedValue({ directoryId: "directory-1", runtime: { path: "codex", version: "1", source: "path" }, protocolVersion: 1, settings: [], models: [{ id: "gpt-5.3-codex", name: "GPT Codex" }], defaultModel: null });
    const user = userEvent.setup();
    render(<App client={controlled} />);
    await user.type(await screen.findByLabelText("Solicitação"), "Corrija o login");
    await chooseOption(user, await screen.findByRole("combobox", { name: "Provedor que executa" }), "codex");
    await chooseOption(user, await screen.findByRole("combobox", { name: "Modelo" }), "gpt-5.3-codex");
    await user.click(screen.getByRole("button", { name: /Criar e executar/ }));
    await waitFor(() => expect(createTask).toHaveBeenCalledWith(expect.objectContaining({ prompt: "Corrija o login" }), { provider: "codex", model: "gpt-5.3-codex" }));
    await waitFor(() => expect(window.location.hash).toBe("#/tasks/task-run"));
    expect(await screen.findByText("Tarefa criada. O agente já começou.")).toBeInTheDocument();
  });

  it("keeps the task when the agent cannot start and says why", async () => {
    window.location.hash = "#/tasks/new";
    const controlled = client();
    const snapshot = await controlled.getSnapshot();
    const created = { ...snapshot.tasks[0]!, id: "task-q", status: "queued" as const };
    vi.spyOn(controlled, "createTask").mockImplementation(async () => {
      vi.spyOn(controlled, "getSnapshot").mockResolvedValue({ ...snapshot, tasks: [...snapshot.tasks, created] });
      return { ...created, executionError: "Nenhum provedor ativo." };
    });
    const user = userEvent.setup();
    render(<App client={controlled} />);
    await user.type(await screen.findByLabelText("Solicitação"), "Corrija o login");
    await user.click(screen.getByRole("button", { name: /Criar e executar/ }));
    expect(await screen.findByText(/A tarefa foi criada, mas o agente não começou: Nenhum provedor ativo\./)).toBeInTheDocument();
    expect(window.location.hash).toBe("#/tasks/task-q");
  });
});

describe("Project page", () => {
  it("lists the project's tasks and explores its own folders", async () => {
    window.location.hash = "#/projects/project-1";
    const user = userEvent.setup();
    render(<App client={client()} />);
    expect(await screen.findByRole("heading", { name: "Projeto", level: 1 })).toBeInTheDocument();
    expect(within(screen.getByRole("region", { name: "Projeto" })).getByRole("link", { name: "Resultado" })).toHaveAttribute("href", "#/tasks/task-1");
    await user.click(within(screen.getByRole("navigation", { name: "Seções do projeto" })).getByRole("link", { name: /Arquivos/ }));
    expect(window.location.hash).toBe("#/projects/project-1/files");
    await user.click(await screen.findByRole("tab", { name: /Todos os arquivos/ }));
    await user.click(await screen.findByRole("button", { name: /package\.json/ }));
    expect(await screen.findByRole("region", { name: "Conteúdo do arquivo" })).toHaveTextContent("{}");
    expect(window.location.hash).toBe("#/projects/project-1/files?directory=directory-1&path=package.json");
  });
});

describe("Pin and delete tasks", () => {
  it("pins a task from its screen and deletes it after confirmation, returning to the project", async () => {
    window.location.hash = "#/tasks/task-1";
    const controlled = client();
    const pin = vi.spyOn(controlled, "pinTask");
    const remove = vi.spyOn(controlled, "deleteTask");
    const confirm = vi.spyOn(window, "confirm").mockReturnValueOnce(false).mockReturnValueOnce(true);
    const user = userEvent.setup();
    render(<App client={controlled} />);
    await user.click(await screen.findByRole("button", { name: "Fixar Resultado" }));
    expect(pin).toHaveBeenCalledWith("task-1", true);
    await user.click(screen.getByRole("button", { name: "Excluir Resultado" }));
    expect(confirm).toHaveBeenCalledTimes(1);
    expect(remove).not.toHaveBeenCalled();
    await user.click(screen.getByRole("button", { name: "Excluir Resultado" }));
    expect(remove).toHaveBeenCalledWith("task-1");
    await waitFor(() => expect(window.location.hash).toBe("#/projects/project-1"));
  });
});

describe("Edit project", () => {
  it("renames the project and a directory label, keeps its path fixed and adds a folder", async () => {
    window.location.hash = "#/projects/project-1";
    const controlled = client();
    const update = vi.spyOn(controlled, "updateProject");
    const user = userEvent.setup();
    render(<App client={controlled} />);
    await user.click(await screen.findByRole("button", { name: /Editar projeto/ }));
    const dialog = within(await screen.findByRole("dialog", { name: "Editar projeto" }));
    const name = dialog.getByLabelText("Nome do projeto");
    await user.clear(name);
    await user.type(name, "Renomeado");
    const labels = dialog.getAllByLabelText("Rótulo do diretório");
    await user.clear(labels[0]!);
    await user.type(labels[0]!, "Raiz");
    expect(dialog.getAllByLabelText("Caminho local absoluto")[0]).toHaveAttribute("readonly");
    await user.click(dialog.getByRole("button", { name: /Adicionar diretório/ }));
    await user.type(dialog.getAllByLabelText("Caminho local absoluto")[1]!, "C:\\Outro");
    await user.click(dialog.getByRole("button", { name: "Salvar alterações" }));
    expect(update).toHaveBeenCalledWith("project-1", { name: "Renomeado", directories: [{ id: "directory-1", name: "Raiz" }, { name: "", path: "C:\\Outro" }] });
    expect(await screen.findByText("Projeto atualizado.")).toBeInTheDocument();
  });
});

describe("Skills and agents", () => {
  const skill = { id: "s1", slug: "gerar-prompts", name: "gerar-prompts", description: "Prompts por repositório", content: "# Gerar prompts", source: "claude" as const, sourcePath: "C:\\Users\\x\\.claude\\skills\\gerar-prompts\\SKILL.md", supportFiles: [], importedHash: "h", createdAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-01-01T00:00:00.000Z" };
  const agent = { id: "a1", name: "Revisor", role: "Revisa código", instructions: "Aponte riscos.", skillIds: ["s1"], provider: "claude", model: null, createdAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-01-01T00:00:00.000Z" };

  it("edits an imported skill without touching the original", async () => {
    window.location.hash = "#/skills";
    const controlled = client();
    vi.spyOn(controlled, "listSkills").mockResolvedValue([skill]);
    const update = vi.spyOn(controlled, "updateSkill").mockResolvedValue({ ...skill, content: "Nova" });
    const user = userEvent.setup();
    render(<App client={controlled} />);
    await user.click(await screen.findByRole("button", { name: /gerar-prompts/ }));
    const form = within(screen.getByRole("form", { name: "Editar gerar-prompts" }));
    expect(form.getByText(/Editar aqui não altera o original/)).toBeInTheDocument();
    await user.clear(form.getByLabelText("Conteúdo"));
    await user.type(form.getByLabelText("Conteúdo"), "Nova");
    await user.click(form.getByRole("button", { name: "Salvar skill" }));
    expect(update).toHaveBeenCalledWith("s1", { name: "gerar-prompts", description: "Prompts por repositório", content: "Nova" });
  });

  it("explains the expected format, previews the attached files and imports with the chosen conflict rule", async () => {
    window.location.hash = "#/skills";
    const controlled = client();
    const preview = vi.spyOn(controlled, "previewCatalogImport").mockResolvedValue({
      skills: [{ name: "gerar-prompts", origin: "claude", status: "conflict", path: "skills/gerar-prompts/SKILL.md" }, { name: "nova", origin: "eleazar", status: "new", path: "skills/nova/SKILL.md" }],
      agents: [{ name: "Revisor", status: "same", path: "agents/revisor.json", missingSkills: [] }], ignored: ["README.txt"], warnings: [] });
    const importCatalog = vi.spyOn(controlled, "importCatalog");
    const user = userEvent.setup();
    render(<App client={controlled} />);
    await user.click(await screen.findByRole("button", { name: "Importar" }));
    const dialog = within(await screen.findByRole("dialog", { name: "Importar skills e agentes" }));
    expect(dialog.getByRole("note")).toHaveTextContent("skills/<nome>/SKILL.md");
    await user.click(dialog.getByRole("button", { name: /Entendi, escolher arquivos/ }));
    const file = new File(["---\nname: nova\n---\nConteúdo"], "SKILL.md", { type: "text/markdown" });
    Object.defineProperty(file, "webkitRelativePath", { value: "minhas/skills/nova/SKILL.md" });
    await user.upload(dialog.getByLabelText("Pasta do catálogo"), file);
    await waitFor(() => expect(dialog.queryByRole("alert")?.textContent ?? "sem erro").toBe("sem erro"));
    await waitFor(() => expect(preview).toHaveBeenCalledWith({ files: [{ path: "minhas/skills/nova/SKILL.md", text: "---\nname: nova\n---\nConteúdo" }] }));
    const list = within(await dialog.findByRole("list", { name: "Prévia da importação" }));
    expect(list.getByText("Conflito")).toBeInTheDocument();
    expect(dialog.getByText("1 arquivo(s) fora do formato foram ignorados.")).toBeInTheDocument();
    await user.click(dialog.getByLabelText(/Manter os dois/));
    await user.click(dialog.getByRole("button", { name: "Importar 2 item(ns)" }));
    expect(importCatalog).toHaveBeenCalledWith({ files: [{ path: "minhas/skills/nova/SKILL.md", text: "---\nname: nova\n---\nConteúdo" }] }, "duplicate");
    expect(await screen.findByText(/Importação concluída/)).toBeInTheDocument();
  });

  const free = { ...skill, id: "s2", slug: "livre", name: "livre", description: "", sourcePath: null };

  it("shows who uses each skill, filters by use and opens the agent and back by keyboard", async () => {
    window.location.hash = "#/skills";
    const controlled = client();
    vi.spyOn(controlled, "listSkills").mockResolvedValue([skill, free]);
    vi.spyOn(controlled, "listAgents").mockResolvedValue([agent]);
    const user = userEvent.setup();
    render(<App client={controlled} />);
    const list = within(await screen.findByRole("list", { name: "Skills cadastradas" }));
    expect(await list.findByRole("button", { name: /gerar-prompts.*Usada por 1 agente/ })).toBeInTheDocument();
    await chooseOption(user, "Filtrar por uso", "unused");
    expect(list.queryByRole("button", { name: /gerar-prompts/ })).not.toBeInTheDocument();
    expect(list.getByRole("button", { name: /livre.*Nenhum agente usa/ })).toBeInTheDocument();
    await user.type(screen.getByLabelText("Buscar skill"), "revisor");
    expect(screen.getByText(/Nenhuma skill corresponde/)).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Limpar filtros" }));
    expect(screen.getByLabelText("Buscar skill")).toHaveFocus();
    await user.type(screen.getByLabelText("Buscar skill"), "revisor");
    expect(list.getAllByRole("button")).toHaveLength(1);

    await user.click(list.getByRole("button", { name: /gerar-prompts/ }));
    expect(screen.getByRole("button", { name: "Salvar skill" })).toHaveAccessibleDescription(/Salvar muda o que eles recebem/);
    screen.getByRole("link", { name: "Revisor" }).focus();
    await user.keyboard("{Enter}");
    await waitFor(() => expect(window.location.hash).toBe("#/agents/a1"));
    expect(await screen.findByRole("form", { name: "Editar Revisor" })).toBeInTheDocument();
    expect(screen.getByRole("heading", { name: "Revisor" })).toHaveFocus();
    expect(within(screen.getByRole("navigation", { name: "Seções de configurações" })).getByRole("link", { name: "Agentes" })).toHaveAttribute("aria-current", "page");
    act(() => window.history.back());
    expect(await screen.findByRole("form", { name: "Editar gerar-prompts" })).toBeInTheDocument();
  });

  it("keeps the draft when deleting or leaving is cancelled, and closes the editor only after the deletion", async () => {
    window.location.hash = "#/skills";
    const controlled = client();
    const snapshot = await controlled.getSnapshot();
    vi.spyOn(controlled, "getSnapshot").mockResolvedValue({ ...snapshot, tasks: [...snapshot.tasks, { ...snapshot.tasks[0]!, id: "task-2", status: "queued", skillIds: ["s1"] }] });
    const listSkills = vi.spyOn(controlled, "listSkills").mockResolvedValue([skill, free]);
    vi.spyOn(controlled, "listAgents").mockResolvedValue([agent]);
    const remove = vi.spyOn(controlled, "deleteSkill").mockRejectedValueOnce(new Error("Falha simulada."));
    const confirm = vi.spyOn(window, "confirm").mockReturnValue(false);
    const user = userEvent.setup();
    try {
      render(<App client={controlled} />);
      await user.click(await screen.findByRole("button", { name: /gerar-prompts/ }));
      await user.type(screen.getByLabelText("Conteúdo"), " rascunho");
      await user.click(screen.getByRole("button", { name: "Excluir" }));
      expect(confirm).toHaveBeenLastCalledWith(expect.stringMatching(/1 agente\(s\): Revisor[\s\S]*1 tarefa\(s\) em aberto[\s\S]*histórico/));
      await user.click(screen.getByRole("button", { name: /livre/ }));
      await user.click(screen.getByRole("link", { name: "Revisor" }));
      expect(confirm).toHaveBeenCalledTimes(3);
      expect(window.location.hash).toBe("#/skills");
      expect(remove).not.toHaveBeenCalled();
      expect(screen.getByLabelText("Conteúdo")).toHaveValue("# Gerar prompts rascunho");

      confirm.mockReturnValue(true);
      await user.click(screen.getByRole("button", { name: "Excluir" }));
      expect(await screen.findByRole("alert")).toHaveTextContent("Falha simulada.");
      expect(screen.getByLabelText("Conteúdo")).toHaveValue("# Gerar prompts rascunho");

      remove.mockResolvedValue([free]);
      listSkills.mockResolvedValue([free]);
      await user.click(screen.getByRole("button", { name: "Excluir" }));
      await waitFor(() => expect(screen.queryByRole("form", { name: /gerar-prompts/ })).not.toBeInTheDocument());
      expect(screen.getByLabelText("Buscar skill")).toHaveFocus();
    } finally { confirm.mockRestore(); }
  });

  it("does not present a skill as unused when the agents could not be read", async () => {
    window.location.hash = "#/skills";
    const controlled = client();
    vi.spyOn(controlled, "listSkills").mockResolvedValue([skill]);
    const listAgents = vi.spyOn(controlled, "listAgents").mockRejectedValue(new Error("offline"));
    const user = userEvent.setup();
    render(<App client={controlled} />);
    expect(await screen.findByRole("button", { name: /gerar-prompts.*Uso não verificado/ })).toBeInTheDocument();
    expect(screen.getByRole("combobox", { name: "Filtrar por uso" })).toBeDisabled();
    listAgents.mockResolvedValue([agent]);
    await user.click(screen.getByRole("button", { name: "Tentar de novo" }));
    expect(await screen.findByRole("button", { name: /gerar-prompts.*Usada por 1 agente/ })).toBeInTheDocument();
  });

  it("warns which agents a replacing import affects and cancels without importing", async () => {
    window.location.hash = "#/skills";
    const controlled = client();
    vi.spyOn(controlled, "listSkills").mockResolvedValue([skill]);
    vi.spyOn(controlled, "listAgents").mockResolvedValue([agent]);
    vi.spyOn(controlled, "previewCatalogImport").mockResolvedValue({
      skills: [{ name: "Gerar-Prompts", origin: "claude", status: "conflict", path: "SKILL.md" }], agents: [], ignored: [], warnings: [] });
    const importCatalog = vi.spyOn(controlled, "importCatalog");
    const user = userEvent.setup();
    render(<App client={controlled} />);
    await screen.findByRole("button", { name: /Usada por 1 agente/ });
    await user.click(screen.getByRole("button", { name: "Importar" }));
    const dialog = within(await screen.findByRole("dialog", { name: "Importar skills e agentes" }));
    await user.click(dialog.getByRole("button", { name: /Entendi, escolher arquivos/ }));
    const file = () => new File(["# Outra"], "SKILL.md", { type: "text/markdown" });
    await user.upload(dialog.getByLabelText("Pasta do catálogo"), file());
    expect(await dialog.findByText(/usada por Revisor/)).toBeInTheDocument();
    expect(dialog.queryByText(/Substituir muda as skills/)).not.toBeInTheDocument();
    await user.click(dialog.getByLabelText(/Substituir pelos importados/));
    expect(dialog.getByText(/Substituir muda as skills que 1 agente\(s\).*Revisor/)).toBeInTheDocument();
    await user.upload(dialog.getByLabelText("Pasta do catálogo"), file());
    expect(await dialog.findByLabelText(/Manter os atuais/)).toBeChecked();
    await user.click(dialog.getByRole("button", { name: "Cancelar" }));
    expect(importCatalog).not.toHaveBeenCalled();
  });

  it("compares and decides each conflict, sums up the effects and asks for a new preview when the old one is refused", async () => {
    window.location.hash = "#/skills";
    const controlled = client();
    vi.spyOn(controlled, "listSkills").mockResolvedValue([skill]);
    vi.spyOn(controlled, "listAgents").mockResolvedValue([agent]);
    const preview = vi.spyOn(controlled, "previewCatalogImport").mockResolvedValue({ revision: "r1", ignored: [], warnings: [],
      skills: [{ id: "skill:0", name: "gerar-prompts", origin: "claude", status: "conflict", path: "SKILL.md", duplicateName: "gerar-prompts (importada)",
        changes: [{ field: "content", redacted: false, lines: [{ kind: "removed", text: "# Gerar prompts" }, { kind: "added", text: "<img src=x>" }] }] }],
      agents: [{ id: "agent:0", name: "Revisor", status: "conflict", path: "agents/revisor.json", duplicateName: "Revisor (importada)", skills: ["gerar-prompts"], missingSkills: [],
        changes: [{ field: "role", redacted: true, lines: [] }] }] });
    const importCatalog = vi.spyOn(controlled, "importCatalog").mockRejectedValue(new Error("O catálogo mudou."));
    const user = userEvent.setup();
    render(<App client={controlled} />);
    await user.click(await screen.findByRole("button", { name: "Importar" }));
    const dialog = within(await screen.findByRole("dialog", { name: "Importar skills e agentes" }));
    await user.click(dialog.getByRole("button", { name: /Entendi, escolher arquivos/ }));
    await user.upload(dialog.getByLabelText("Pasta do catálogo"), new File(["# Outra"], "SKILL.md", { type: "text/markdown" }));
    const decision = (name: string) => within(dialog.getByRole("group", { name: `Decisão para ${name}` }));
    await dialog.findByRole("list", { name: "Prévia da importação" });
    expect(dialog.getByRole("button", { name: "Nada a importar" })).toBeDisabled();
    await user.click(dialog.getByText("Ver diferenças de gerar-prompts"));
    const diff = dialog.getByLabelText("Conteúdo de gerar-prompts: atual e importado");
    expect(diff).toHaveTextContent("− # Gerar prompts + <img src=x>");
    expect(diff.querySelector("img")).toBeNull();
    expect(dialog.getByText(/parecem segredos foram omitidos/)).toBeInTheDocument();

    await user.click(dialog.getByLabelText(/Substituir pelos importados/));
    await user.click(decision("skill gerar-prompts").getByRole("radio", { name: "Duplicar" }));
    expect(decision("agente Revisor").getByRole("radio", { name: "Substituir" })).toBeChecked();
    const summary = dialog.getByRole("region", { name: "Resumo dos efeitos" });
    expect(summary).toHaveTextContent("Skills: 0 a criar, 0 a substituir, 1 a duplicar, 0 sem mudança.");
    expect(summary).toHaveTextContent("Agente Revisor usará as skills: gerar-prompts (importada).");
    expect(importCatalog).not.toHaveBeenCalled();
    await user.click(dialog.getByRole("button", { name: "Importar 2 item(ns)" }));
    expect(importCatalog).toHaveBeenCalledWith({ files: [{ path: "SKILL.md", text: "# Outra" }] }, "replace", { revision: "r1", decisions: { "skill:0": "duplicate" } });

    expect(await dialog.findByRole("alert")).toHaveTextContent("O catálogo mudou.");
    expect(dialog.getByRole("button", { name: "Importar 2 item(ns)" })).toBeDisabled();
    await user.click(dialog.getByRole("button", { name: "Atualizar prévia" }));
    await waitFor(() => expect(dialog.getByRole("list", { name: "Prévia da importação" })).toHaveFocus());
    expect(preview).toHaveBeenCalledTimes(2);
    expect(dialog.queryByRole("alert")).not.toBeInTheDocument();
    expect(decision("skill gerar-prompts").getByRole("radio", { name: "Ignorar" })).toBeChecked();
    await user.click(dialog.getByRole("button", { name: "Cancelar" }));
    expect(importCatalog).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  });

  it("previews undoing the last import, changes nothing until confirmed and asks for a new preview when refused", async () => {
    window.location.hash = "#/skills";
    const controlled = client();
    vi.spyOn(controlled, "listSkills").mockResolvedValue([skill]);
    const ready = { available: true as const, revision: "u1", importedAt: "2026-01-01T12:00:00.000Z", expiresAt: "2026-01-01T12:30:00.000Z", blocked: [] as string[],
      skills: { removed: [{ id: "s9", name: "nova" }], restored: [{ id: "s1", name: "gerar-prompts", changes: [{ field: "content" as const, redacted: false, lines: [{ kind: "removed" as const, text: "Importado" }, { kind: "added" as const, text: "Original" }] }] }] },
      agents: { removed: [], restored: [] } };
    const preview = vi.spyOn(controlled, "previewCatalogUndo").mockResolvedValue(ready);
    const undo = vi.spyOn(controlled, "undoCatalogImport").mockRejectedValueOnce(new Error("Nada foi desfeito."));
    const user = userEvent.setup();
    render(<App client={controlled} />);
    const openDialog = async () => {
      await user.click(await screen.findByRole("button", { name: "Desfazer última importação" }));
      return within(await screen.findByRole("dialog", { name: "Desfazer última importação" }));
    };
    let dialog = await openDialog();
    const list = await dialog.findByRole("list", { name: "Prévia da reversão" });
    expect(list).toHaveTextContent("Restaurargerar-prompts");
    expect(list).toHaveTextContent("Removernova");
    expect(dialog.getByRole("region", { name: "Resumo da reversão" })).toHaveTextContent("Skills: 1 a restaurar, 1 a remover.");
    await user.click(dialog.getByRole("button", { name: "Cancelar" }));
    expect(undo).not.toHaveBeenCalled();

    dialog = await openDialog();
    await user.click(await dialog.findByRole("button", { name: "Desfazer importação" }));
    expect(undo).toHaveBeenCalledWith("u1");
    expect(await dialog.findByRole("alert")).toHaveTextContent("Nada foi desfeito.");
    expect(dialog.getByRole("button", { name: "Desfazer importação" })).toBeDisabled();
    preview.mockResolvedValueOnce({ ...ready, blocked: ["O catálogo mudou depois da importação."] });
    await user.click(dialog.getByRole("button", { name: "Atualizar prévia" }));
    expect(await dialog.findByText(/O catálogo mudou depois da importação/)).toBeInTheDocument();
    expect(dialog.getByRole("button", { name: "Desfazer importação" })).toBeDisabled();
    await user.click(dialog.getByRole("button", { name: "Atualizar prévia" }));
    await waitFor(() => expect(dialog.getByRole("button", { name: "Desfazer importação" })).toBeEnabled());
    await user.click(dialog.getByRole("button", { name: "Desfazer importação" }));
    expect(await screen.findByText(/Importação desfeita\. Skills: 1 restaurada\(s\), 1 removida\(s\)/)).toBeInTheDocument();

    preview.mockResolvedValue({ available: false });
    dialog = await openDialog();
    expect(await dialog.findByText(/Nenhuma importação para desfazer/)).toBeInTheDocument();
    expect(dialog.queryByRole("button", { name: "Desfazer importação" })).not.toBeInTheDocument();
  });

  it("does not undo an import over a draft of an item that would be removed", async () => {
    window.location.hash = "#/skills";
    const controlled = client();
    vi.spyOn(controlled, "listSkills").mockResolvedValue([skill]);
    vi.spyOn(controlled, "previewCatalogUndo").mockResolvedValue({ available: true, revision: "u1", importedAt: "2026-01-01T12:00:00.000Z", expiresAt: "2026-01-01T12:30:00.000Z", blocked: [],
      skills: { removed: [{ id: "s1", name: "gerar-prompts" }], restored: [] }, agents: { removed: [], restored: [] } });
    const user = userEvent.setup();
    render(<App client={controlled} />);
    await user.click(await screen.findByRole("button", { name: /gerar-prompts/ }));
    await user.type(screen.getByLabelText("Conteúdo"), " rascunho");
    await user.click(screen.getByRole("button", { name: "Desfazer última importação" }));
    const dialog = within(await screen.findByRole("dialog", { name: "Desfazer última importação" }));
    expect(await dialog.findByRole("alert")).toHaveTextContent("mudanças não salvas");
    expect(dialog.getByRole("button", { name: "Desfazer importação" })).toBeDisabled();
    await user.click(dialog.getByRole("button", { name: "Cancelar" }));
    expect(screen.getByLabelText("Conteúdo")).toHaveValue("# Gerar prompts rascunho");
  });

  it("shows the name each copy will really get as the decisions about items with the same name change", async () => {
    window.location.hash = "#/skills";
    const controlled = client();
    vi.spyOn(controlled, "listSkills").mockResolvedValue([skill]);
    vi.spyOn(controlled, "listAgents").mockResolvedValue([agent]);
    const twin = { name: "gerar-prompts", origin: "claude" as const, status: "conflict" as const, changes: [] };
    vi.spyOn(controlled, "previewCatalogImport").mockResolvedValue({ revision: "r1", agents: [], ignored: [], warnings: [], skills: [
      { ...twin, id: "skill:0", path: "a/SKILL.md", duplicateName: "gerar-prompts (importada)", duplicateNames: ["gerar-prompts (importada)"] },
      { ...twin, id: "skill:1", path: "b/SKILL.md", duplicateName: "gerar-prompts (importada 2)", duplicateNames: ["gerar-prompts (importada)", "gerar-prompts (importada 2)"] },
    ] });
    const user = userEvent.setup();
    render(<App client={controlled} />);
    await user.click(await screen.findByRole("button", { name: "Importar" }));
    const dialog = within(await screen.findByRole("dialog", { name: "Importar skills e agentes" }));
    await user.click(dialog.getByRole("button", { name: /Entendi, escolher arquivos/ }));
    await user.upload(dialog.getByLabelText("Pasta do catálogo"), new File(["# Outra"], "SKILL.md", { type: "text/markdown" }));
    await user.click(await dialog.findByLabelText(/Manter os dois/));
    const summary = dialog.getByRole("region", { name: "Resumo dos efeitos" });
    expect(summary).toHaveTextContent("entra gerar-prompts (importada).");
    expect(summary).toHaveTextContent("entra gerar-prompts (importada 2).");
    const first = within(dialog.getAllByRole("group", { name: "Decisão para skill gerar-prompts" })[0]!);
    for (const choice of ["Ignorar", "Substituir"]) {
      await user.click(first.getByRole("radio", { name: choice }));
      expect(summary).toHaveTextContent("entra gerar-prompts (importada).");
      expect(summary).not.toHaveTextContent("(importada 2)");
    }
  });

  it("keeps an agent draft when choosing another one or leaving by the address is refused", async () => {
    window.location.hash = "#/agents";
    const controlled = client();
    vi.spyOn(controlled, "listAgents").mockResolvedValue([agent, { ...agent, id: "a2", name: "Leitor", role: "Lê" }]);
    const confirm = vi.spyOn(window, "confirm").mockReturnValue(false);
    const user = userEvent.setup();
    try {
      render(<App client={controlled} />);
      const list = within(await screen.findByRole("list", { name: "Agentes cadastrados" }));
      await user.click(await list.findByRole("button", { name: /Revisor/ }));
      await user.type(screen.getByLabelText("Função"), " rascunho");
      await user.click(list.getByRole("button", { name: /Leitor/ }));
      expect(confirm).toHaveBeenCalledTimes(1);
      act(() => { window.location.hash = "#/skills"; });
      await waitFor(() => expect(confirm).toHaveBeenCalledTimes(2));
      expect(window.location.hash).toBe("#/agents");
      expect(screen.getByLabelText("Função")).toHaveValue("Revisa código rascunho");
      const unload = new Event("beforeunload", { cancelable: true });
      window.dispatchEvent(unload);
      expect(unload.defaultPrevented).toBe(true);

      confirm.mockReturnValue(true);
      act(() => { window.location.hash = "#/skills"; });
      expect(await screen.findByRole("region", { name: "Skills" })).toBeInTheDocument();
      expect(confirm).toHaveBeenCalledTimes(3);
    } finally { confirm.mockRestore(); }
  });

  it("creates an agent with skills and a preferred provider", async () => {
    window.location.hash = "#/agents";
    const controlled = client();
    vi.spyOn(controlled, "listSkills").mockResolvedValue([skill]);
    const create = vi.spyOn(controlled, "createAgent").mockResolvedValue(agent);
    const user = userEvent.setup();
    render(<App client={controlled} />);
    await user.click(await screen.findByRole("button", { name: /Novo agente/ }));
    const form = within(screen.getByRole("form", { name: "Novo agente" }));
    await user.type(form.getByLabelText("Nome"), "Revisor");
    await user.type(form.getByLabelText("Função"), "Revisa código");
    await chooseOption(user, form.getByLabelText("Provedor preferido"), "claude");
    await user.click(await form.findByRole("checkbox", { name: /gerar-prompts/ }));
    await user.click(form.getByRole("button", { name: "Criar agente" }));
    expect(create).toHaveBeenCalledWith({ name: "Revisor", role: "Revisa código", instructions: "", skillIds: ["s1"], provider: "claude", model: null });
  });

  it("filters, selects and removes task skills by keyboard before saving", async () => {
    window.location.hash = "#/tasks/new";
    const controlled = client();
    vi.spyOn(controlled, "listSkills").mockResolvedValue([
      skill, { ...skill, id: "s3", name: "formatacao" }, { ...skill, id: "s2", name: "documentacao" },
    ]);
    vi.spyOn(controlled, "listAgents").mockResolvedValue([agent]);
    const createTask = vi.spyOn(controlled, "createTask");
    const user = userEvent.setup();
    render(<App client={controlled} />);
    await user.type(await screen.findByLabelText("Solicitação"), "Revise o módulo");
    await user.click(await screen.findByText(/Agente e skills/));
    await chooseOption(user, screen.getByRole("combobox", { name: /^Agente/ }), "a1");
    const inherited = screen.getByRole("checkbox", { name: "gerar-prompts" });
    expect(inherited).toBeChecked();
    expect(inherited).toBeDisabled();
    expect(screen.getByText("Skills desta tarefa (1)")).toBeInTheDocument();

    const search = screen.getByRole("searchbox", { name: "Filtrar skills" });
    await user.type(search, "doc");
    expect(screen.queryByRole("checkbox", { name: "formatacao" })).not.toBeInTheDocument();
    await user.keyboard("{ArrowDown}{Enter}");
    expect(screen.getByRole("checkbox", { name: "documentacao" })).toBeChecked();
    const chips = within(screen.getByRole("list", { name: "Skills selecionadas" }));
    expect(chips.getByText("Do agente")).toBeInTheDocument();
    expect(chips.getByRole("button", { name: "Remover documentacao" })).toBeInTheDocument();
    await user.clear(search);
    await user.keyboard("{ArrowDown} ");
    expect(screen.getByRole("checkbox", { name: "formatacao" })).toBeChecked();
    expect(chips.getAllByRole("button").at(-1)).toHaveAccessibleName("Remover formatacao");
    expect(screen.getByText("Skills desta tarefa (3)")).toBeInTheDocument();
    await user.keyboard("{ArrowUp}{Backspace}");
    expect(search).toHaveFocus();
    expect(chips.queryByRole("button", { name: "Remover formatacao" })).not.toBeInTheDocument();
    expect(screen.getByText("Skills desta tarefa (2)")).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Só salvar na fila" }));
    expect(createTask).toHaveBeenCalledWith(expect.objectContaining({ agentProfileId: "a1", skillIds: ["s2"] }), null);
  });
});

describe("Task workspace", () => {
  it("allows choosing Claude as the first provider for a text task", async () => {
    window.location.hash = "#/tasks/task-1";
    const controlled = client();
    const snapshot = await controlled.getSnapshot();
    const queued = { ...snapshot.tasks[0]!, kind: "planning", status: "queued" as const };
    vi.spyOn(controlled, "getSnapshot").mockResolvedValue({ ...snapshot, tasks: [queued], runs: [] });
    const executeTask = vi.spyOn(controlled, "executeTask").mockResolvedValue(queued);
    const user = userEvent.setup();
    render(<App client={controlled} />);

    await user.click(await screen.findByRole("button", { name: "Executar tarefa" }));
    const provider = screen.getByLabelText("Provedor");
    expect(selectValue(provider)).toBe("");
    await chooseOption(user, provider, "claude");
    expect(screen.getByText(/já entrou e trabalha só nas pastas desta tarefa/i)).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Executar agora" }));
    expect(executeTask).toHaveBeenCalledWith(queued.id, "claude");
  });

  it("offers the providers the host registered, without the disabled or signed-out ones", async () => {
    window.location.hash = "#/tasks/task-1";
    const controlled = client();
    const snapshot = await controlled.getSnapshot();
    const queued = { ...snapshot.tasks[0]!, status: "queued" as const };
    vi.spyOn(controlled, "getSnapshot").mockResolvedValue({ ...snapshot, tasks: [queued], runs: [] });
    vi.spyOn(controlled, "getProviderStatuses").mockResolvedValue([
      providerStatus("codex", { authenticated: false }), providerStatus("quarto", { label: "Quarto agente" }),
      providerStatus("claude", { preferences: { enabled: false, automatic: true, executablePath: null, defaultModel: null } }),
      providerStatus("antigravity", { preferences: { enabled: true, automatic: false, executablePath: null, defaultModel: "m-b" } })]);
    vi.spyOn(controlled, "getProviderConfig").mockImplementation(async (provider) => catalog(provider, "1", ["m-a", "m-b"], "m-a"));
    const executeTask = vi.spyOn(controlled, "executeTask").mockResolvedValue(queued);
    const user = userEvent.setup();
    render(<App client={controlled} />);
    await user.click(await screen.findByRole("button", { name: "Executar tarefa" }));
    const provider = screen.getByLabelText("Provedor");
    await waitFor(async () => expect((await openOptions(user, provider)).map((option) => option.textContent)).toEqual(["Usar padrão", "Automático", "Codex (falta entrar na conta)", "Quarto agente", "Antigravity"]));
    expect(screen.getByRole("option", { name: /Codex/ })).toHaveAttribute("aria-disabled", "true");
    expect(screen.getByText(/Escolhe entre Codex, Quarto agente conforme/)).toBeInTheDocument();
    await chooseOption(user, provider, "antigravity");
    expect(selectValue(await screen.findByLabelText("Modelo"))).toBe("");
    expect(screen.getByLabelText("Modelo")).toHaveTextContent("Seu padrão (m-b)");
    await chooseOption(user, provider, "quarto");
    await user.click(screen.getByRole("button", { name: "Executar agora" }));
    expect(executeTask).toHaveBeenCalledWith(queued.id, "quarto");
  });

  it("opens the providers screen and applies what the host answers", async () => {
    window.location.hash = "#/providers";
    const controlled = client();
    const statuses = vi.spyOn(controlled, "getProviderStatuses").mockResolvedValue([providerStatus("antigravity", { authenticated: null })]);
    const verify = vi.spyOn(controlled, "verifyProvider").mockResolvedValue([providerStatus("antigravity")]);
    vi.spyOn(controlled, "updateProvider").mockRejectedValue(new Error("O executavel informado nao existe."));
    const user = userEvent.setup();
    render(<App client={controlled} />);
    const card = within(await screen.findByRole("article", { name: "Antigravity" }));
    expect(statuses).toHaveBeenCalledWith(false, true);
    expect(card.getByText("Login não confirmado")).toBeInTheDocument();
    await user.click(card.getByRole("button", { name: /Verificar conexão/ }));
    expect(verify).toHaveBeenCalledWith("antigravity");
    expect(await card.findByText("Pronto")).toBeInTheDocument();
    await user.click(card.getByLabelText("Ativo"));
    expect(await screen.findByRole("alert")).toHaveTextContent("O executavel informado nao existe.");
  });

  it("shows the version read again after a CLI update, even when the updater fails", async () => {
    window.location.hash = "#/providers";
    const controlled = client();
    const at = (version: string) => [providerStatus("antigravity", { version, updateCommand: "agy update", updateAvailability: { state: "available", version: "1.5.12" } })];
    const statuses = vi.spyOn(controlled, "getProviderStatuses").mockResolvedValue(at("1.5.9"));
    controlled.updateProviderCli = vi.fn()
      .mockResolvedValueOnce({ statuses: at("1.5.10"), before: "1.5.9", after: "1.5.10" })
      .mockRejectedValueOnce(new Error("O atualizador oficial não concluiu."));
    const user = userEvent.setup();
    render(<App client={controlled} />);
    const card = within(await screen.findByRole("article", { name: "Antigravity" }));
    const refresh = screen.getByRole("button", { name: "Consultar versões" });
    await waitFor(() => expect(refresh).toBeEnabled());
    await user.click(refresh);
    expect(statuses).toHaveBeenCalledWith(true, true);
    const update = async () => {
      await user.click(card.getByRole("button", { name: "Atualizar CLI" }));
      await user.click(card.getByRole("button", { name: "Confirmar atualização" }));
    };
    await update();
    expect(await card.findByText("1.5.10")).toBeInTheDocument();
    statuses.mockClear().mockResolvedValue(at("1.5.11"));
    await update();
    expect(await screen.findByRole("alert")).toHaveTextContent("O atualizador oficial não concluiu.");
    expect(statuses).toHaveBeenCalledWith(true, true);
    expect(card.getByText("1.5.11")).toBeInTheDocument();
  });

  it("offers only the announced Codex models and sends the chosen one", async () => {
    window.location.hash = "#/tasks/task-1";
    const controlled = client();
    const snapshot = await controlled.getSnapshot();
    const queued = { ...snapshot.tasks[0]!, status: "queued" as const };
    vi.spyOn(controlled, "getSnapshot").mockResolvedValue({ ...snapshot, tasks: [queued], runs: [] });
    const getProviderConfig = vi.spyOn(controlled, "getProviderConfig").mockResolvedValue({ directoryId: "directory-1", runtime: { path: "codex", version: "9.9.9", source: "path" }, protocolVersion: 1, settings: [], models: [{ id: "m-a", name: "Modelo A" }, { id: "m-b", name: "Modelo B" }], defaultModel: "m-a" });
    const executeTask = vi.spyOn(controlled, "executeTask").mockResolvedValue(queued);
    const user = userEvent.setup();
    render(<App client={controlled} />);
    await user.click(await screen.findByRole("button", { name: "Executar tarefa" }));
    expect(getProviderConfig).not.toHaveBeenCalled();
    expect(screen.queryByLabelText("Modelo")).not.toBeInTheDocument();
    await chooseOption(user, screen.getByLabelText("Provedor"), "codex");
    const model = await screen.findByLabelText("Modelo");
    expect(getProviderConfig).toHaveBeenCalledWith("codex", "directory-1");
    expect((await openOptions(user, model)).map((option) => option.textContent)).toEqual(["Padrão anunciado (Modelo A)", "Modelo A", "Modelo B"]);
    expect(screen.getByText("9.9.9")).toBeInTheDocument();
    await chooseOption(user, model, "m-b");
    await user.click(screen.getByRole("button", { name: "Executar agora" }));
    expect(executeTask).toHaveBeenCalledWith(queued.id, "codex", { model: "m-b" });
  });

  it("keeps a success notice on its route and drops it when the route changes", async () => {
    window.location.hash = "#/projects";
    const controlled = client();
    render(<App client={controlled} />);
    const user = userEvent.setup();
    await user.click(await screen.findByRole("button", { name: /Atualizar/ }));
    expect(await screen.findAllByText("Painel atualizado.")).not.toHaveLength(0);
    await user.click(screen.getByRole("link", { name: "Tarefas" }));
    await waitFor(() => expect(screen.queryByText("Painel atualizado.")).not.toBeInTheDocument());
    await user.click(screen.getByRole("link", { name: "Projetos" }));
    await screen.findByRole("heading", { name: "Projetos", level: 1 });
    expect(screen.queryByText("Painel atualizado.")).not.toBeInTheDocument();
  });

  it("offers resuming the previous session only as an explicit opt-in and shows the API refusal", async () => {
    window.location.hash = "#/tasks/task-2";
    const controlled = client();
    const snapshot = await controlled.getSnapshot();
    const previous = { ...snapshot.tasks[0]!, status: "completed" as const };
    const queued = { ...previous, id: "task-2", status: "queued" as const };
    const earlier = { ...snapshot.runs[0]!, transport: "acp" as const, sessionId: "sess-1" };
    vi.spyOn(controlled, "getSnapshot").mockResolvedValue({ ...snapshot, tasks: [queued, previous], runs: [earlier] });
    vi.spyOn(controlled, "getProviderConfig").mockResolvedValue(catalog("codex", "1", [], null, true));
    const executeTask = vi.spyOn(controlled, "executeTask").mockRejectedValueOnce(new Error("Retomada nao suportada.")).mockResolvedValue(queued);
    const user = userEvent.setup();
    render(<App client={controlled} />);
    await user.click(await screen.findByRole("button", { name: "Executar tarefa" }));
    await chooseOption(user, screen.getByLabelText("Provedor"), "codex");
    const resume = await screen.findByLabelText(/Continuar a conversa anterior/);
    expect(resume).not.toBeChecked();
    await user.click(resume);
    await user.click(screen.getByRole("button", { name: "Executar agora" }));
    expect(executeTask).toHaveBeenCalledWith(queued.id, "codex", { sessionId: "sess-1" });
    expect(await screen.findByText("Retomada nao suportada.")).toBeInTheDocument();
    await user.click(screen.getByLabelText(/Continuar a conversa anterior/));
    await user.click(screen.getByRole("button", { name: "Executar agora" }));
    expect(executeTask).toHaveBeenLastCalledWith(queued.id, "codex");
  });

  it("runs Claude as a full ACP provider for any task kind, with its own catalog and model", async () => {
    window.location.hash = "#/tasks/task-1";
    const controlled = client();
    const snapshot = await controlled.getSnapshot();
    const queued = { ...snapshot.tasks[0]!, kind: "implementation", status: "queued" as const };
    vi.spyOn(controlled, "getSnapshot").mockResolvedValue({ ...snapshot, tasks: [queued], runs: [] });
    const getProviderConfig = vi.spyOn(controlled, "getProviderConfig").mockResolvedValue(catalog("claude", "3.4.5", ["sonnet", "opus"], "sonnet"));
    const executeTask = vi.spyOn(controlled, "executeTask").mockResolvedValue(queued);
    const user = userEvent.setup();
    render(<App client={controlled} />);
    await user.click(await screen.findByRole("button", { name: "Executar tarefa" }));
    await chooseOption(user, screen.getByLabelText("Provedor"), "claude");
    const model = await screen.findByLabelText("Modelo");
    expect(getProviderConfig).toHaveBeenCalledWith("claude", queued.targetDirectoryId);
    expect((await openOptions(user, model)).map((option) => option.textContent)).toEqual(["Padrão anunciado (sonnet)", "sonnet", "opus"]);
    expect(screen.getByText("3.4.5")).toBeInTheDocument();
    expect(screen.queryByText(/sem acesso aos arquivos/i)).not.toBeInTheDocument();
    await chooseOption(user, model, "opus");
    await user.click(screen.getByRole("button", { name: "Executar agora" }));
    expect(executeTask).toHaveBeenCalledWith(queued.id, "claude", { model: "opus" });
  });

  it("shows a visible Claude catalog failure and sends no model", async () => {
    window.location.hash = "#/tasks/task-1";
    const controlled = client();
    const snapshot = await controlled.getSnapshot();
    const queued = { ...snapshot.tasks[0]!, status: "queued" as const };
    vi.spyOn(controlled, "getSnapshot").mockResolvedValue({ ...snapshot, tasks: [queued], runs: [] });
    vi.spyOn(controlled, "getProviderConfig").mockRejectedValue(new Error("Claude indisponivel"));
    const executeTask = vi.spyOn(controlled, "executeTask").mockResolvedValue(queued);
    const user = userEvent.setup();
    render(<App client={controlled} />);
    await user.click(await screen.findByRole("button", { name: "Executar tarefa" }));
    await chooseOption(user, screen.getByLabelText("Provedor"), "claude");
    expect(await screen.findByRole("alert")).toHaveTextContent("Claude indisponivel");
    expect(screen.queryByLabelText("Modelo")).not.toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Executar agora" }));
    expect(executeTask).toHaveBeenCalledWith(queued.id, "claude");
  });

  it("drops the chosen model and ignores a late catalog when the provider changes", async () => {
    window.location.hash = "#/tasks/task-1";
    const controlled = client();
    const snapshot = await controlled.getSnapshot();
    const queued = { ...snapshot.tasks[0]!, status: "queued" as const };
    vi.spyOn(controlled, "getSnapshot").mockResolvedValue({ ...snapshot, tasks: [queued], runs: [] });
    let releaseCodex: (value: ReturnType<typeof catalog>) => void = () => undefined;
    vi.spyOn(controlled, "getProviderConfig").mockImplementation((provider) => provider === "codex"
      ? new Promise((resolve) => { releaseCodex = resolve; })
      : Promise.resolve(catalog("claude", "1.0.0", ["haiku"], null)));
    const executeTask = vi.spyOn(controlled, "executeTask").mockResolvedValue(queued);
    const user = userEvent.setup();
    render(<App client={controlled} />);
    await user.click(await screen.findByRole("button", { name: "Executar tarefa" }));
    await chooseOption(user, screen.getByLabelText("Provedor"), "codex");
    await chooseOption(user, screen.getByLabelText("Provedor"), "claude");
    expect((await openOptions(user, await screen.findByLabelText("Modelo"))).map((option) => option.textContent)).toContain("haiku");
    await user.keyboard("{Escape}");
    await act(async () => releaseCodex(catalog("codex", "9.0.0", ["gpt-late"], null)));
    expect(screen.queryByText("gpt-late")).not.toBeInTheDocument();
    expect(screen.queryByText("9.0.0")).not.toBeInTheDocument();
    await chooseOption(user, screen.getByLabelText("Modelo"), "haiku");
    await chooseOption(user, screen.getByLabelText("Provedor"), "codex");
    await chooseOption(user, screen.getByLabelText("Provedor"), "claude");
    expect(selectValue(await screen.findByLabelText("Modelo"))).toBe("");
    await user.click(screen.getByRole("button", { name: "Executar agora" }));
    expect(executeTask).toHaveBeenCalledWith(queued.id, "claude");
  });

  it("loads the Antigravity catalog and sends the selected model", async () => {
    window.location.hash = "#/tasks/task-9";
    const controlled = client();
    const snapshot = await controlled.getSnapshot();
    const queued = { ...snapshot.tasks[0]!, id: "task-9", status: "queued" as const };
    vi.spyOn(controlled, "getSnapshot").mockResolvedValue({ ...snapshot, tasks: [queued], runs: [] });
    const config = vi.spyOn(controlled, "getProviderConfig").mockImplementation(async (provider) => catalog(provider, "1.5.9", ["gemini-4-neon"], null, true));
    const executeTask = vi.spyOn(controlled, "executeTask").mockResolvedValue(queued);
    const user = userEvent.setup();
    render(<App client={controlled} />);
    await user.click(await screen.findByRole("button", { name: "Executar tarefa" }));
    await chooseOption(user, screen.getByLabelText("Provedor"), "antigravity");
    await chooseOption(user, await screen.findByLabelText("Modelo"), "gemini-4-neon");
    await user.click(screen.getByRole("button", { name: "Executar agora" }));
    expect(config).toHaveBeenCalledWith("antigravity", queued.targetDirectoryId);
    expect(executeTask).toHaveBeenCalledWith(queued.id, "antigravity", { model: "gemini-4-neon" });
  });

  it("offers resume only for the same provider, scope and announced loadSession", async () => {
    window.location.hash = "#/tasks/task-9";
    const controlled = client();
    const snapshot = await controlled.getSnapshot();
    const base = snapshot.tasks[0]!;
    const queued = { ...base, id: "task-9", status: "queued" as const };
    const sibling = { ...base, id: "task-codex" };
    const otherScope = { ...base, id: "task-other", directoryIds: ["directory-1", "directory-2"] };
    const run = (id: string, taskId: string, provider: string, sessionId: string) => ({ ...snapshot.runs[0]!, id, taskId, provider, transport: "acp" as const, sessionId });
    const runs = [run("run-claude-other-scope", "task-other", "claude", "s-x"), run("run-codex", "task-codex", "codex", "s-codex"), run("run-claude", "task-codex", "claude", "s-claude")];
    vi.spyOn(controlled, "getSnapshot").mockResolvedValue({ ...snapshot, tasks: [queued, sibling, otherScope], runs });
    const config = vi.spyOn(controlled, "getProviderConfig").mockImplementation(async (provider) => catalog(provider, "1", [], null, true));
    const executeTask = vi.spyOn(controlled, "executeTask").mockResolvedValue(queued);
    const user = userEvent.setup();
    render(<App client={controlled} />);
    await user.click(await screen.findByRole("button", { name: "Executar tarefa" }));
    await chooseOption(user, screen.getByLabelText("Provedor"), "codex");
    expect(await screen.findByLabelText(/conversa anterior com o Codex/)).not.toBeChecked();
    await chooseOption(user, screen.getByLabelText("Provedor"), "claude");
    const resume = await screen.findByLabelText(/conversa anterior com o Claude/);
    expect(screen.queryByLabelText(/run-codex/)).not.toBeInTheDocument();
    await user.click(resume);
    await user.click(screen.getByRole("button", { name: "Executar agora" }));
    expect(executeTask).toHaveBeenCalledWith(queued.id, "claude", { sessionId: "s-claude" });
    await user.click(await screen.findByRole("button", { name: "Executar tarefa" }));
    expect(selectValue(screen.getByLabelText("Provedor"))).toBe("");
    expect(screen.queryByLabelText(/conversa anterior/)).not.toBeInTheDocument();
    // Declared false, undeclared and a failed catalog must never offer resuming.
    config.mockImplementation(async (provider) => catalog(provider, "1", [], null, false));
    await chooseOption(user, screen.getByLabelText("Provedor"), "codex");
    await screen.findByText(/Versão do/);
    expect(screen.queryByLabelText(/conversa anterior/)).not.toBeInTheDocument();
    config.mockImplementation(async (provider) => catalog(provider, "2", [], null));
    await chooseOption(user, screen.getByLabelText("Provedor"), "claude");
    await screen.findByText("2");
    expect(screen.queryByLabelText(/conversa anterior/)).not.toBeInTheDocument();
    config.mockRejectedValue(new Error("catalogo indisponivel"));
    await chooseOption(user, screen.getByLabelText("Provedor"), "codex");
    expect(await screen.findByRole("alert")).toHaveTextContent("catalogo indisponivel");
    expect(screen.queryByLabelText(/conversa anterior/)).not.toBeInTheDocument();
  });

  it("shows a catalog failure and runs Codex without inventing a model", async () => {
    window.location.hash = "#/tasks/task-1";
    const controlled = client();
    const snapshot = await controlled.getSnapshot();
    const queued = { ...snapshot.tasks[0]!, status: "queued" as const };
    vi.spyOn(controlled, "getSnapshot").mockResolvedValue({ ...snapshot, tasks: [queued], runs: [] });
    vi.spyOn(controlled, "getProviderConfig").mockRejectedValue(new Error("Codex indisponivel"));
    const executeTask = vi.spyOn(controlled, "executeTask").mockResolvedValue(queued);
    const user = userEvent.setup();
    render(<App client={controlled} />);
    await user.click(await screen.findByRole("button", { name: "Executar tarefa" }));
    await chooseOption(user, screen.getByLabelText("Provedor"), "codex");
    expect(await screen.findByText(/Codex indisponivel/)).toBeInTheDocument();
    expect(screen.queryByLabelText("Modelo")).not.toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Executar agora" }));
    expect(executeTask).toHaveBeenCalledWith(queued.id, "codex");
  });

  it("answers an agent permission from Precisa de você without treating it as a scope approval", async () => {
    window.location.hash = "#/approvals";
    const controlled = client();
    const snapshot = await controlled.getSnapshot();
    const running = { ...snapshot.tasks[0]!, status: "running" as const, dispatchLease: "lease-1" };
    const run = { ...snapshot.runs[0]!, status: "running" as const, finishedAt: null };
    vi.spyOn(controlled, "getSnapshot").mockResolvedValue({ ...snapshot, tasks: [{ ...running, status: "waiting_approval" }], runs: [run] });
    const base = await controlled.getExecutionDetail("run-1");
    vi.spyOn(controlled, "getExecutionDetail").mockResolvedValue({ ...base, execution: run, task: running, permissions: [{ id: "perm-1", executionId: "run-1", toolCallId: "t", title: "Executar npm test", toolKind: "execute", toolName: "shell", locations: [], requiresElevation: false,
      options: [{ id: "ok", name: "Permitir uma vez", kind: "allow_once" }, { id: "always", name: "Sempre permitir", kind: "allow_always" }, { id: "no", name: "Recusar", kind: "reject_once" }], status: "pending", selectedOptionId: null, createdAt: run.startedAt!, resolvedAt: null }] });
    const respond = vi.spyOn(controlled, "respondPermission");
    const decide = vi.spyOn(controlled, "decideApproval");
    render(<App client={controlled} />);
    await waitFor(() => expect(window.location.hash).toBe("#/inbox"));
    expect(screen.queryByRole("link", { name: "Aprovações" })).not.toBeInTheDocument();
    const card = within(await screen.findByRole("group", { name: "Permissão: Executar npm test" }));
    expect(card.getByRole("button", { name: "Sempre permitir" })).toBeDisabled();
    expect(screen.getByRole("link", { name: "Abrir tarefa: Resultado" })).toHaveAttribute("href", "#/tasks/task-1");
    await userEvent.click(card.getByRole("button", { name: "Permitir uma vez" }));
    expect(respond).toHaveBeenCalledWith("run-1", "perm-1", "ok");
    expect(decide).not.toHaveBeenCalled();
  });

  it("approves the folders of a task from Precisa de você", async () => {
    window.location.hash = "#/inbox";
    const controlled = client();
    const snapshot = await controlled.getSnapshot();
    vi.spyOn(controlled, "getSnapshot").mockResolvedValue({ ...snapshot, tasks: [{ ...snapshot.tasks[0]!, status: "waiting_approval", dispatchLease: null }], runs: [] });
    const decide = vi.spyOn(controlled, "decideApproval");
    render(<App client={controlled} />);
    const scope = within(await screen.findByRole("group", { name: "Pastas de Resultado" }));
    await userEvent.click(scope.getByRole("button", { name: /Aprovar pastas/ }));
    expect(decide).toHaveBeenCalledWith("task-1", "approve");
    expect(await screen.findByText("Pastas aprovadas. A tarefa voltou à fila.")).toBeInTheDocument();
  });

  it("creates a task from the sidebar composer and reports execution, failure, and retry", async () => {
    const controlled = client();
    let snapshot = await controlled.getSnapshot();
    const queued = { ...snapshot.tasks[0]!, id: "task-new", title: "Revisar o checkout", prompt: "Revisar o tratamento de falhas.", status: "queued" as const };
    const activeRun = { ...snapshot.runs[0]!, id: "run-new", taskId: queued.id, status: "running" as const, finishedAt: null, summary: null };
    vi.spyOn(controlled, "getSnapshot").mockImplementation(async () => snapshot);
    const createTask = vi.spyOn(controlled, "createTask").mockImplementation(async () => {
      snapshot = { ...snapshot, tasks: [queued] };
      return queued;
    });
    const executeTask = vi.spyOn(controlled, "executeTask").mockImplementation(async () => {
      const running = { ...queued, status: "running" as const };
      snapshot = {
        ...snapshot,
        tasks: [running],
        runs: [activeRun],
        logs: [{ id: "log-1", executionId: activeRun.id, level: "info", message: "Provedor iniciado no diretório-alvo.", createdAt: queued.createdAt }],
      };
      return running;
    });
    const retryTask = vi.spyOn(controlled, "retryTask").mockImplementation(async () => {
      snapshot = { ...snapshot, tasks: [queued] };
    });
    const user = userEvent.setup();
    render(<App client={controlled} />);

    await user.click(await screen.findByRole("button", { name: "Mais opções" }));
    await user.click(await screen.findByRole("link", { name: /Tarefa detalhada/ }));
    await user.type(await screen.findByLabelText("Título"), queued.title);
    await user.type(screen.getByLabelText("Solicitação"), queued.prompt);
    await user.click(screen.getByRole("button", { name: "Só salvar na fila" }));
    const status = await screen.findByRole("status", { name: "Status da tarefa" });
    expect(status).toHaveTextContent("Na fila");
    expect(screen.getByText(queued.prompt)).toBeInTheDocument();
    expect(window.location.hash).toBe("#/tasks/task-new");
    expect(screen.getByText("Tarefa salva na fila.")).toBeInTheDocument();
    expect(createTask).toHaveBeenCalledWith({ projectId: queued.projectId, targetDirectoryId: queued.targetDirectoryId, directoryIds: queued.directoryIds, title: queued.title, prompt: queued.prompt, priority: "normal" }, null);

    await user.click(screen.getByRole("button", { name: "Executar tarefa" }));
    await user.click(screen.getByRole("button", { name: "Executar agora" }));
    expect(executeTask).toHaveBeenCalledWith(queued.id, undefined);
    await waitFor(() => expect(status).toHaveTextContent("Trabalhando"));
    expect(screen.getByText("Provedor iniciado no diretório-alvo.")).toBeInTheDocument();

    snapshot = {
      ...snapshot,
      tasks: [{ ...queued, status: "failed" }],
      runs: [{ ...activeRun, status: "failed", summary: JSON.stringify({ error: "O checkout ficou indisponível." }) }],
    };
    await waitFor(() => expect(status).toHaveTextContent("Parou com erro"), { timeout: 4_000 });
    expect(screen.getByText("O checkout ficou indisponível.")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Tentar de novo" })).toHaveClass("primary");
    await user.click(screen.getByText("Mais"));
    await user.click(screen.getByRole("button", { name: /Reenfileirar sem executar/ }));
    await waitFor(() => expect(status).toHaveTextContent("Na fila"));
    expect(retryTask).toHaveBeenCalledWith(queued.id);
    expect(screen.queryByText("O checkout ficou indisponível.")).not.toBeInTheDocument();
  }, 9_000);

  it("explains that approval blocks execution and returns the task to the queue", async () => {
    window.location.hash = "#/tasks/task-1";
    const controlled = client();
    let snapshot = await controlled.getSnapshot();
    const task = snapshot.tasks[0]!;
    snapshot = {
      ...snapshot,
      tasks: [{ ...task, status: "waiting_approval" }],
      runs: [],
      approvals: [{ id: task.id, taskId: task.id, title: task.title, description: "Revise os diretórios afetados.", action: "Liberar para a fila" }],
    };
    vi.spyOn(controlled, "getSnapshot").mockImplementation(async () => snapshot);
    const decideApproval = vi.spyOn(controlled, "decideApproval").mockImplementation(async () => {
      snapshot = { ...snapshot, tasks: [{ ...task, status: "queued" }], approvals: [] };
    });
    const user = userEvent.setup();
    render(<App client={controlled} />);
    const status = await screen.findByRole("status", { name: "Status da tarefa" });
    expect(status).toHaveTextContent("Aguardando aprovação");
    expect(screen.queryByRole("button", { name: "Executar tarefa" })).not.toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Revisar aprovação" }));
    await user.click(screen.getByRole("button", { name: "Aprovar proposta" }));
    await waitFor(() => expect(status).toHaveTextContent("Na fila"));
    expect(decideApproval).toHaveBeenCalledWith(task.id, "approve");
    expect(screen.getByRole("button", { name: "Executar tarefa" })).toBeInTheDocument();
  });

  it("keeps polling while a permission waits, so a turn that ends by itself leaves the board", async () => {
    window.location.hash = "#/tasks/task-1";
    vi.useFakeTimers();
    try {
      const controlled = client();
      const initial = await controlled.getSnapshot();
      const task = initial.tasks[0]!;
      const run = initial.runs[0]!;
      const getSnapshot = vi.spyOn(controlled, "getSnapshot")
        .mockResolvedValueOnce({ ...initial, tasks: [{ ...task, status: "waiting_approval", dispatchLease: "lease-1" }], runs: [{ ...run, status: "running", finishedAt: null }] })
        .mockResolvedValue({ ...initial, tasks: [{ ...task, status: "failed", dispatchLease: null }], runs: [{ ...run, status: "failed", summary: "Tempo esgotado" }] });
      // The session stream says nothing, so only the board's own polling can bring the new state.
      vi.spyOn(controlled, "streamExecutionEvents").mockImplementation(() => new Promise(() => undefined));
      await act(async () => render(<App client={controlled} />));
      expect(getSnapshot).toHaveBeenCalledTimes(1);
      const waiting = screen.getByRole("status", { name: "Status da tarefa" }).textContent;
      await act(async () => { await vi.advanceTimersByTimeAsync(2_000); });
      expect(getSnapshot).toHaveBeenCalledTimes(2);
      expect(screen.getByRole("status", { name: "Status da tarefa" }).textContent).not.toBe(waiting);
      await act(async () => { await vi.advanceTimersByTimeAsync(6_000); });
      expect(getSnapshot).toHaveBeenCalledTimes(2);
    } finally { vi.useRealTimers(); }
  });

  it("does not poll for a scope approval, which only the operator can end", async () => {
    window.location.hash = "#/tasks/task-1";
    vi.useFakeTimers();
    try {
      const controlled = client();
      const initial = await controlled.getSnapshot();
      const getSnapshot = vi.spyOn(controlled, "getSnapshot")
        .mockResolvedValue({ ...initial, tasks: [{ ...initial.tasks[0]!, status: "waiting_approval", dispatchLease: null }], runs: [] });
      await act(async () => render(<App client={controlled} />));
      await act(async () => { await vi.advanceTimersByTimeAsync(20_000); });
      expect(getSnapshot).toHaveBeenCalledTimes(1);
    } finally { vi.useRealTimers(); }
  });

  it("stops polling at completion, keeps previous executions accessible and renders agent content safely", async () => {
    window.location.hash = "#/tasks/task-1/conversation";
    vi.useFakeTimers();
    const controlled = client();
    const initial = await controlled.getSnapshot();
    const task = initial.tasks[0]!;
    const previous = { ...initial.runs[0]!, id: "run-previous", status: "failed" as const, summary: "Falha anterior" };
    const run = {
      ...initial.runs[0]!,
      output: "**Concluído.** [Leia](https://example.com) [Atalho](javascript:alert%281%29)\n\n![Imagem do agente](https://example.com/tracker.png)\n\n<script>alert(1)</script>",
    };
    const completed = { ...initial, runs: [run, previous] };
    const getSnapshot = vi.spyOn(controlled, "getSnapshot")
      .mockResolvedValueOnce({ ...initial, tasks: [{ ...task, status: "running" }], runs: [{ ...run, status: "running" }, previous] })
      .mockResolvedValue(completed);
    const getExecutionDetail = vi.spyOn(controlled, "getExecutionDetail").mockImplementation(async (id) => ({
      execution: id === run.id ? run : previous,
      task,
      project: initial.projects[0]!,
      logs: [],
      files: [],
      history: completed.runs,
    }));
    const { container } = await act(async () => render(<App client={controlled} />));
    expect(screen.getByRole("status", { name: "Status da tarefa" })).toHaveTextContent("Trabalhando");

    await act(async () => { await vi.advanceTimersByTimeAsync(2_000); });
    expect(screen.getByRole("status", { name: "Status da tarefa" })).toHaveTextContent("Pronta para revisar");
    expect(screen.getByText("Concluído.").tagName).toBe("STRONG");
    expect(screen.getByRole("link", { name: "Leia" })).toHaveAttribute("rel", "noopener noreferrer");
    expect(screen.getByText("[Imagem: Imagem do agente]")).toBeInTheDocument();
    expect(screen.queryByRole("link", { name: "Atalho" })).not.toBeInTheDocument();
    expect(container.querySelector("img, script")).toBeNull();
    await act(async () => { await vi.advanceTimersByTimeAsync(6_000); });
    expect(getSnapshot).toHaveBeenCalledTimes(2);

    vi.useRealTimers();
    const user = userEvent.setup();
    // The run page stays reachable from the history.
    window.location.hash = `#/executions/${run.id}`;
    const history = await screen.findByRole("complementary", { name: "Histórico da tarefa" });
    await user.click(within(history).getByRole("button", { name: /Parou com erro/ }));
    await waitFor(() => expect(getExecutionDetail).toHaveBeenCalledWith(previous.id));
    expect(await screen.findByText("Falha anterior")).toBeInTheDocument();
  });
});

describe("Control Room routes", () => {
  it("navigates to a dedicated task screen instead of scrolling inside overview", async () => {
    window.location.hash = "#/projects";
    render(<App client={client()} />);
    expect(await screen.findByRole("heading", { name: "Projetos" })).toBeInTheDocument();
    await userEvent.click(screen.getByRole("link", { name: "Tarefas" }));
    await waitFor(() => expect(window.location.hash).toBe("#/tasks"));
    expect(screen.getAllByRole("heading", { name: "Fila de tarefas" })).toHaveLength(2);
  });

  it("keeps the application shell around a direct execution URL", async () => {
    window.location.hash = "#/executions/run-1";
    render(<App client={client()} />);
    expect(await screen.findByRole("heading", { name: "Resultado" })).toBeInTheDocument();
    expect(screen.getByRole("link", { name: /Eleazar/i })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Criar tarefa relacionada" })).toBeInTheDocument();
  });

  it("restores a collapsed sidebar preference", async () => {
    window.localStorage.setItem("eleazar.sidebarCollapsed", "true");
    render(<App client={client()} />);
    expect(await screen.findByRole("heading", { name: "O que vamos construir?" })).toBeInTheDocument();
    expect(document.querySelector(".shell")).toHaveClass("sidebar-collapsed");
  });

  it("starts narrow screens with a compact sidebar without overwriting the desktop preference", async () => {
    window.localStorage.setItem("eleazar.sidebarCollapsed", "false");
    vi.stubGlobal("matchMedia", vi.fn((query: string) => ({ matches: query.includes("max-width") })));
    render(<App client={client()} />);
    const user = userEvent.setup();
    await user.click(screen.getByRole("button", { name: "Expandir menu" }));
    expect(screen.getByRole("button", { name: "Recolher menu" })).toHaveAttribute("aria-expanded", "true");
    await user.click(screen.getByRole("link", { name: "Tarefas" }));
    expect(await screen.findByRole("button", { name: "Expandir menu" })).toHaveAttribute("aria-expanded", "false");
    expect(window.localStorage.getItem("eleazar.sidebarCollapsed")).toBe("false");
  });

  it("opens a new chat by default and exposes the overview in the main menu", async () => {
    render(<App client={client()} />);
    expect(await screen.findByText("Modo local · API loopback")).toBeInTheDocument();
    expect(await screen.findByRole("heading", { name: "O que vamos construir?" })).toBeInTheDocument();
    const menu = within(screen.getByRole("navigation", { name: "Navegação principal" }));
    expect(menu.getAllByRole("link").map((link) => link.textContent)).toEqual(["Início", "Chat", "Tarefas", "Projetos", "Central Git", "Orquestração", "Metas", "Automações", "Consumo", "Histórico", "Configurações"]);
    expect(menu.getByRole("link", { name: "Chat" })).toHaveAttribute("aria-current", "location");
    expect(screen.getAllByRole("link", { name: "Nova conversa" }).every((link) => link.getAttribute("href") === "#/chat")).toBe(true);
    expect(screen.queryByRole("heading", { name: "Próximas tarefas" })).not.toBeInTheDocument();
    window.location.hash = "#/overview";
    expect(await screen.findByRole("heading", { name: "Início" })).toBeInTheDocument();
  });

  it("uses the saved start page on launch and honors a direct link on reload", async () => {
    const controlled = client();
    window.history.replaceState(null, "", "#/settings");
    const setup = render(<App client={controlled} />);
    await chooseOption(userEvent.setup(), await screen.findByRole("combobox", { name: "Ao abrir o Control Room" }), "Início");
    setup.unmount();
    window.history.replaceState(null, "", "#/");
    const home = render(<App client={controlled} />);
    expect(await screen.findByRole("region", { name: "Visão geral" })).toBeInTheDocument();
    expect(window.location.hash).toBe("#/overview");
    home.unmount();
    window.history.replaceState(null, "", "#/tasks");
    render(<App client={controlled} />);
    expect(await screen.findByRole("heading", { name: "Fila de tarefas" })).toBeInTheDocument();
  });

  it("remembers a loaded project conversation and falls back if it was removed", async () => {
    const controlled = client();
    const conversation = await controlled.createConversation({ projectId: "project-1" });
    const href = `#/projects/project-1/chat/${encodeURIComponent(conversation.id)}`;
    window.history.replaceState(null, "", href);
    const chat = render(<App client={controlled} />);
    await waitFor(() => expect(window.localStorage.getItem("eleazar.lastChat")).toBe(href));
    chat.unmount();
    window.localStorage.setItem("eleazar.startupPage", JSON.stringify("last-chat"));
    window.history.replaceState(null, "", "#/");
    vi.spyOn(controlled, "getConversation").mockRejectedValue(Object.assign(new Error("Conversa nao encontrada."), { status: 404 }));
    render(<App client={controlled} />);
    await waitFor(() => expect(window.location.hash).toBe("#/chat"));
    expect(window.localStorage.getItem("eleazar.lastChat")).toBeNull();
  });

  it("shows available consumption and links to project chat while other activity survives a conversation error", async () => {
    window.location.hash = "#/overview";
    const controlled = client();
    const conversation = await controlled.createConversation({ projectId: "project-1" });
    const list = vi.spyOn(controlled, "listConversations").mockResolvedValueOnce([{ ...conversation, title: "Planejamento" }]).mockRejectedValue(new Error("offline"));
    const codex = providerStatus("codex");
    vi.spyOn(controlled, "getProviderStatuses").mockResolvedValue([{ ...codex, usage: { ...codex.usage, usedPercent: 36 } }]);
    const home = render(<App client={controlled} />);
    expect(await screen.findByRole("link", { name: /Planejamento/ })).toHaveAttribute("href", `#/projects/project-1/chat/${encodeURIComponent(conversation.id)}`);
    expect(await screen.findByRole("progressbar", { name: "Consumo de Codex" })).toHaveValue(36);
    home.unmount();
    list.mockClear();
    render(<App client={controlled} />);
    expect(await screen.findByText("Não foi possível carregar as conversas recentes.")).toBeInTheDocument();
    expect(within(screen.getByRole("region", { name: "Continue de onde parou" })).getByRole("link", { name: /Resultado/ })).toHaveAttribute("href", "#/tasks/task-1");
  });

  it("resizes workspace panels with the keyboard and restores their widths and visibility", async () => {
    const controlled = client();
    const workspace = render(<App client={controlled} />);
    const navigation = screen.getByRole("separator", { name: "Redimensionar navegação" });
    fireEvent.keyDown(navigation, { key: "ArrowRight" });
    expect(navigation).toHaveAttribute("aria-valuenow", "236");
    const conversations = screen.getByRole("separator", { name: "Redimensionar conversas" });
    fireEvent.keyDown(conversations, { key: "End" });
    expect(conversations).toHaveAttribute("aria-valuenow", "332");
    await userEvent.click(screen.getByRole("button", { name: "Conversas" }));
    window.location.hash = "#/tasks/task-1";
    const context = await screen.findByRole("separator", { name: "Redimensionar contexto da tarefa" });
    fireEvent.keyDown(context, { key: "ArrowLeft" });
    expect(context).toHaveAttribute("aria-valuenow", "298");
    await userEvent.click(screen.getByRole("button", { name: "Contexto" }));
    workspace.unmount();
    render(<App client={controlled} />);
    expect(screen.getByRole("separator", { name: "Redimensionar navegação" })).toHaveAttribute("aria-valuenow", "236");
    const contextToggle = await screen.findByRole("button", { name: "Contexto" });
    expect(contextToggle).toHaveAttribute("aria-expanded", "false");
    await userEvent.click(contextToggle);
    expect(screen.getByRole("separator", { name: "Redimensionar contexto da tarefa" })).toHaveAttribute("aria-valuenow", "298");
    window.location.hash = "#/chat";
    const conversationToggle = await screen.findByRole("button", { name: "Conversas" });
    expect(conversationToggle).toHaveAttribute("aria-expanded", "false");
    await userEvent.click(conversationToggle);
    expect(screen.getByRole("separator", { name: "Redimensionar conversas" })).toHaveAttribute("aria-valuenow", "332");
  });

  it("opens the compact conversation list and closes it after selecting a conversation", async () => {
    vi.stubGlobal("matchMedia", vi.fn((query: string) => ({ matches: query.includes("max-width") })));
    const controlled = client();
    const conversation = await controlled.createConversation();
    const title = "Histórico de um projeto";
    vi.spyOn(controlled, "listConversations").mockResolvedValue([{ ...conversation, title }]);
    const user = userEvent.setup();
    render(<App client={controlled} />);
    const toggle = screen.getByRole("button", { name: "Conversas", hidden: true });
    const list = document.getElementById(toggle.getAttribute("aria-controls")!)!;
    expect(toggle).toHaveAttribute("aria-controls", list.id);
    expect(toggle).toHaveAttribute("aria-expanded", "false");
    expect(list).not.toBeVisible();
    await user.click(toggle);
    expect(toggle).toHaveAttribute("aria-expanded", "true");
    expect(list).toHaveClass("is-open");
    expect(list).toBeVisible();
    await user.keyboard("{Escape}");
    expect(toggle).toHaveAttribute("aria-expanded", "false");
    expect(toggle).toHaveFocus();
    await user.click(toggle);
    const link = await within(list).findByRole("link", { name: title });
    await user.click(link);
    await waitFor(() => expect(window.location.hash).toBe(`#/chat/${conversation.id}`));
    expect(link).toHaveAttribute("aria-current", "page");
    expect(toggle).toHaveAttribute("aria-expanded", "false");
  });

  it("joins runs and records under Histórico and the setup screens under Configurações", async () => {
    window.location.hash = "#/executions";
    const user = userEvent.setup();
    render(<App client={client()} />);
    const history = within(await screen.findByRole("navigation", { name: "Histórico" }));
    expect(within(screen.getByRole("navigation", { name: "Navegação principal" })).getByRole("link", { name: "Histórico" })).toHaveAttribute("aria-current", "location");
    await user.click(history.getByRole("link", { name: "Registros" }));
    await waitFor(() => expect(window.location.hash).toBe("#/logs"));
    expect(await screen.findByRole("combobox", { name: "Filtrar nível dos logs" })).toBeInTheDocument();
    window.location.hash = "#/settings";
    const settings = within(await screen.findByRole("region", { name: "Configurações" }));
    const sections = within(settings.getByRole("navigation", { name: "Seções de configurações" }));
    expect(settings.queryByRole("region", { name: "Limites de execução" })).not.toBeInTheDocument();
    expect(settings.getByRole("region", { name: "Interface" })).toBeInTheDocument();
    expect(sections.getByRole("link", { name: /^Provedores/ })).toHaveAttribute("href", "#/providers");
    expect(sections.getByRole("link", { name: /^Agentes/ })).toHaveAttribute("href", "#/agents");
    await user.click(sections.getByRole("link", { name: /^Skills/ }));
    await waitFor(() => expect(window.location.hash).toBe("#/skills"));
    expect(sections.getByRole("link", { name: "Skills" })).toHaveAttribute("aria-current", "page");
    expect(within(screen.getByRole("navigation", { name: "Você está em" })).getByRole("link", { name: "Configurações" })).toHaveAttribute("href", "#/settings");
  });


  it("salva os limites global e por provedor em Configurações", async () => {
    window.location.hash = "#/settings/limits";
    const controlled = client();
    const save = vi.spyOn(controlled, "saveExecutionLimits");
    const user = userEvent.setup();
    render(<App client={controlled} />);
    const global = await screen.findByRole("spinbutton", { name: "Execuções simultâneas no total" });
    const codex = await screen.findByRole("spinbutton", { name: /Limite de Codex/i });
    expect(global).toHaveValue(3);
    expect(codex).toHaveValue(2);
    await user.clear(global);
    await user.type(global, "5");
    await user.clear(codex);
    await user.type(codex, "4");
    await user.click(screen.getByRole("button", { name: "Salvar limites" }));
    expect(await screen.findByText("Limites salvos.")).toBeInTheDocument();
    expect(save).toHaveBeenCalledWith({ global: 5, providers: expect.objectContaining({ codex: 4 }) });
  });

  it("switches themes and persists the manual preference", async () => {
    window.location.hash = "#/settings";
    render(<App client={client()} />);
    const user = userEvent.setup();
    await screen.findByRole("region", { name: "Configurações" });
    expect(document.documentElement.dataset.theme).toBe("light");
    await user.click(screen.getByRole("button", { name: "Ativar modo escuro" }));
    expect(document.documentElement.dataset.theme).toBe("dark");
    expect(window.localStorage.getItem("eleazar.theme")).toBe("dark");
    expect(screen.getByRole("button", { name: "Ativar modo claro" })).toHaveAttribute("aria-pressed", "true");
  });

  it("uses the saved theme before falling back to the system preference", async () => {
    window.localStorage.setItem("eleazar.theme", "light");
    vi.stubGlobal("matchMedia", vi.fn().mockReturnValue({ matches: true }));
    render(<App client={client()} />);
    await screen.findByRole("heading", { name: "O que vamos construir?" });
    expect(document.documentElement.dataset.theme).toBe("light");
  });

  it("uses the system preference on a first visit", async () => {
    vi.stubGlobal("matchMedia", vi.fn().mockReturnValue({ matches: true }));
    render(<App client={client()} />);
    await screen.findByRole("heading", { name: "O que vamos construir?" });
    expect(document.documentElement.dataset.theme).toBe("dark");
  });

  it("keeps where agents work in the project page only and registers new projects with the automatic default", async () => {
    const controlled = client();
    const snapshot = await controlled.getSnapshot();
    snapshot.projects[0]!.isolation = "direct";
    const update = vi.spyOn(controlled, "updateProjectIsolation"); const register = vi.spyOn(controlled, "registerProject");
    window.location.hash = "#/projects/project-1";
    render(<App client={controlled} />);
    await chooseOption(userEvent, await screen.findByLabelText("Onde o agente trabalha em Projeto"), "worktree");
    expect(update).toHaveBeenCalledWith("project-1", "worktree");
    window.location.hash = "#/projects";
    expect(await screen.findByRole("link", { name: "Abrir Projeto" })).toHaveAttribute("href", "#/projects/project-1");
    await userEvent.click(await screen.findByRole("button", { name: "Cadastrar projeto" }));
    await userEvent.type(screen.getByLabelText("Nome do projeto"), "Novo");
    await userEvent.type(screen.getByLabelText("Caminho local absoluto"), "C:/novo");
    expect(within(screen.getByRole("dialog")).queryByRole("combobox")).not.toBeInTheDocument();
    expect(within(screen.getByRole("dialog")).getByText(/Onde o agente trabalha é automático/)).toBeInTheDocument();
    await userEvent.click(within(screen.getByRole("dialog")).getByRole("button", { name: "Cadastrar projeto" }));
    await waitFor(() => expect(register).toHaveBeenCalledWith({ name: "Novo", directories: [{ name: "", path: "C:/novo" }] }));
  });

  it("turns on Delegar sem perguntar for one project", async () => {
    const controlled = client();
    const update = vi.spyOn(controlled, "updateProjectAutoDelegate");
    window.location.hash = "#/projects/project-1";
    render(<App client={controlled} />);
    const toggle = await screen.findByRole("checkbox", { name: "Delegar sem perguntar" });
    expect(toggle).not.toBeChecked();
    await userEvent.click(toggle);
    expect(update).toHaveBeenCalledWith("project-1", true);
  });

  it("opens a chat with the project pinned in its context", async () => {
    const controlled = client();
    const create = vi.spyOn(controlled, "createConversation");
    window.location.hash = "#/projects/project-1/chat";
    const user = userEvent.setup();
    render(<App client={controlled} />);
    await user.type(await screen.findByRole("textbox", { name: "Mensagem" }), "Revise o login");
    await user.click(screen.getByRole("button", { name: "Enviar" }));
    await waitFor(() => expect(create).toHaveBeenCalledWith({ projectId: "project-1" }));
    await waitFor(() => expect(window.location.hash).toBe("#/projects/project-1/chat/c1"));
    expect(within(screen.getByRole("navigation", { name: "Seções do projeto" })).getByRole("link", { name: /Chat/ })).toHaveAttribute("aria-current", "page");
  });

  it("sends the folders picked in the form as already confirmed", async () => {
    window.location.hash = "#/tasks/new";
    const controlled = client();
    const snapshot = await controlled.getSnapshot();
    const second = { id: "directory-2", name: "API", path: "C:\\Projeto\\api", createdAt: snapshot.projects[0]!.createdAt, isGitRepository: true };
    vi.spyOn(controlled, "getSnapshot").mockResolvedValue({ ...snapshot, projects: [{ ...snapshot.projects[0]!, directories: [...snapshot.projects[0]!.directories, second] }] });
    const create = vi.spyOn(controlled, "createTask");
    const user = userEvent.setup();
    render(<App client={controlled} />);
    await user.type(await screen.findByLabelText("Solicitação"), "Integre as pastas");
    await user.click(screen.getByText("Tipo, prioridade e pastas"));
    await user.click(screen.getByRole("checkbox", { name: "API" }));
    await user.click(screen.getByRole("button", { name: "Só salvar na fila" }));
    expect(create).toHaveBeenCalledWith(expect.objectContaining({ directoryIds: ["directory-1", "directory-2"], scopeConfirmed: true }), null);
  });

  it("covers the screen with a loading overlay instead of leaving it blank", async () => {
    const controlled = client();
    let deliver: () => void = () => undefined;
    const original = controlled.getSnapshot;
    controlled.getSnapshot = () => new Promise((resolve) => { deliver = () => void original().then(resolve); });
    window.location.hash = "#/tasks";
    const { container } = render(<App client={controlled} />);
    expect(container.querySelector(".loading-overlay")).toHaveTextContent("Carregando sala de controle…");
    deliver();
    await waitFor(() => expect(screen.queryByText("Carregando sala de controle…")).not.toBeInTheDocument());
  });

  it("closes the launch dialog while the host still prepares the worktree", async () => {
    const controlled = client();
    const snapshot = await controlled.getSnapshot();
    snapshot.tasks[0]!.status = "queued";
    controlled.executeTask = () => { snapshot.tasks[0]!.status = "planning"; return new Promise(() => undefined); };
    window.location.hash = "#/tasks/task-1";
    render(<App client={controlled} />);
    await userEvent.click(await screen.findByRole("button", { name: "Executar tarefa" }));
    await userEvent.click(await screen.findByRole("button", { name: "Executar agora" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument(), { timeout: 4_000 });
  });

  it("creates a related task with the complete execution context inherited", async () => {
    window.location.hash = "#/executions/run-1";
    const controlled = client(); const createTask = vi.spyOn(controlled, "createTask");
    render(<App client={controlled} />);
    await userEvent.click(await screen.findByRole("button", { name: "Criar tarefa relacionada" }));
    await userEvent.type(screen.getByLabelText("Título"), "Próxima etapa");
    await userEvent.type(screen.getByLabelText("Prompt"), "Continue a análise");
    await userEvent.click(screen.getByRole("button", { name: "Criar tarefa" }));
    await waitFor(() => expect(createTask).toHaveBeenCalledWith(expect.objectContaining({ projectId: "project-1", targetDirectoryId: "directory-1", directoryIds: ["directory-1"], priority: "normal", kind: "planning", title: "Próxima etapa", prompt: "Continue a análise" })));
  });
});

function catalog(provider: AcpProvider, version: string, models: string[], defaultModel: string | null, loadSession?: boolean) {
  return { directoryId: "directory-1", runtime: { path: provider, version, source: "path" }, protocolVersion: 1, settings: [], models: models.map((id) => ({ id, name: id })), defaultModel, ...(loadSession === undefined ? {} : { capabilities: { loadSession } }) };
}

const providerNames: Record<string, string> = { codex: "Codex", antigravity: "Antigravity", claude: "Claude Code" };
function providerStatus(provider: string, fields: Partial<ProviderStatus> = {}): ProviderStatus {
  return { provider, label: providerNames[provider] ?? provider, available: true, authenticated: true, version: "1.0.0", detail: "ok", executable: { path: `C:\\${provider}.exe`, source: "user" },
    transport: "acp", roles: { implementer: true, reviewer: true }, login: { command: `${provider} login`, hint: "Entre na sua conta." },
    preferences: { enabled: true, automatic: true, executablePath: null, defaultModel: null }, verification: null, fetchedAt: "2026-01-01T00:00:00.000Z",
    usage: { source: "eleazar_executions", usedPercent: null, resetAt: null, windowDurationMins: null, totalTokens: 0, lifetimeTokens: null, todayTokens: null }, ...fields };
}
describe("Navigation", () => {
  it("opens the command palette with Ctrl+K and jumps to a task by name", async () => {
    window.location.hash = "#/tasks";
    const user = userEvent.setup();
    render(<App client={client()} />);
    await screen.findByRole("heading", { name: "Fila de tarefas", level: 1 });
    await user.keyboard("{Control>}k{/Control}");
    const search = await screen.findByRole("combobox", { name: "Buscar tarefas, projetos e telas" });
    await user.type(search, "resul");
    expect(screen.getByRole("option", { name: /Resultado/ })).toHaveAttribute("aria-selected", "true");
    await user.keyboard("{Enter}");
    await waitFor(() => expect(window.location.hash).toBe("#/tasks/task-1"));
    expect(screen.queryByRole("combobox", { name: "Buscar tarefas, projetos e telas" })).not.toBeInTheDocument();
  });

  it("shows where the operator is and links each level of the breadcrumb", async () => {
    window.location.hash = "#/tasks/task-1/files";
    render(<App client={client()} />);
    const trail = within(await screen.findByRole("navigation", { name: "Você está em" }));
    await waitFor(() => expect(trail.getByRole("link", { name: "Resultado" })).toHaveAttribute("href", "#/tasks/task-1"));
    expect(trail.getByRole("link", { name: "Projetos" })).toHaveAttribute("href", "#/projects");
    expect(trail.getByRole("link", { name: "Projeto" })).toHaveAttribute("href", "#/projects/project-1");
    expect(trail.getByText("Arquivos")).toHaveAttribute("aria-current", "location");
    expect(screen.getByRole("link", { name: "Voltar para Resultado" })).toHaveAttribute("href", "#/tasks/task-1");
    await userEvent.click(trail.getByRole("link", { name: "Resultado" }));
    await waitFor(() => expect(window.location.hash).toBe("#/tasks/task-1"));
    expect(screen.getByRole("link", { name: "Voltar para Projeto" })).toHaveAttribute("href", "#/projects/project-1");
    await userEvent.click(screen.getByRole("link", { name: "Voltar para Projeto" }));
    await waitFor(() => expect(window.location.hash).toBe("#/projects/project-1"));
  });

  it("opens the project page from the sidebar and remembers a collapsed project", async () => {
    window.location.hash = "#/overview";
    const user = userEvent.setup();
    render(<App client={client()} />);
    const sidebar = within(await screen.findByRole("navigation", { name: "Projetos e tarefas" }));
    await user.click(sidebar.getByRole("link", { name: "Projeto" }));
    await waitFor(() => expect(window.location.hash).toBe("#/projects/project-1"));
    expect(sidebar.getByRole("link", { name: "Projeto" })).toHaveAttribute("aria-current", "page");
    await user.click(sidebar.getByRole("button", { name: "Recolher Projeto" }));
    expect(sidebar.getByRole("button", { name: "Expandir Projeto" })).toHaveAttribute("aria-expanded", "false");
    expect(JSON.parse(window.localStorage.getItem("eleazar.collapsedProjects") ?? "[]")).toEqual(["project-1"]);
  });

  it("returns from an execution to its task", async () => {
    window.location.hash = "#/executions/run-1";
    const user = userEvent.setup();
    render(<App client={client()} />);
    await user.click(await screen.findByRole("button", { name: /Voltar à tarefa/ }));
    expect(window.location.hash).toBe("#/tasks/task-1");
  });
});

function client(): ControlRoomClient {
  const snapshot: ControlRoomSnapshot = { projects: [{ id: "project-1", name: "Projeto", path: "C:\\Projeto", directories: [{ id: "directory-1", name: "Principal", path: "C:\\Projeto", createdAt: "2026-01-01T00:00:00.000Z", isGitRepository: true }], isolation: "worktree", createdAt: "2026-01-01T00:00:00.000Z" }], tasks: [{ id: "task-1", projectId: "project-1", targetDirectoryId: "directory-1", directoryIds: ["directory-1"], usesWorktree: false, title: "Resultado", prompt: "Teste", priority: "normal", status: "completed", kind: "planning", worktreePath: null, createdAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-01-01T00:00:00.000Z" }], runs: [{ id: "run-1", taskId: "task-1", provider: "codex", status: "completed", startedAt: "2026-01-01T00:00:00.000Z", finishedAt: "2026-01-01T00:00:01.000Z", summary: "Resultado" }], logs: [], approvals: [] };
  const detail: ExecutionDetail = { execution: snapshot.runs[0]!, task: snapshot.tasks[0]!, project: snapshot.projects[0]!, logs: [], files: [], history: snapshot.runs };
  return { getSnapshot: async () => snapshot, getExecutionDetail: async () => detail, getProviderStatuses: async () => ["codex", "antigravity", "claude"].map((id) => providerStatus(id)), verifyProvider: async () => [], getExecutionLimits: async () => ({ global: 3, providers: {} }), saveExecutionLimits: async (limits) => limits, updateProvider: async () => [], registerProject: async () => snapshot.projects[0]!, updateProjectIsolation: async () => snapshot.projects[0]!, updateProjectAutoDelegate: async (_id, autoDelegate) => ({ ...snapshot.projects[0]!, autoDelegate }), updateProject: async (_id, input) => ({ ...snapshot.projects[0]!, name: input.name }), createTask: async () => snapshot.tasks[0]!, executeTask: async () => snapshot.tasks[0]!, getProviderConfig: async (_provider, directoryId) => ({ directoryId, runtime: { path: "acp", version: "1.0.0", source: "path" }, protocolVersion: 1, settings: [], models: [], defaultModel: null }), getCodexConfig: async () => ({ directoryId: "directory-1", runtime: { path: "codex", version: "1.0.0", source: "path" }, protocolVersion: 1, settings: [], models: [], defaultModel: null }), streamExecutionEvents: async () => true, cancelExecution: async () => undefined, respondPermission: async () => undefined, retryTask: async () => undefined, decideApproval: async () => undefined, sendTaskMessage: async () => snapshot.tasks[0]!, suggestCommit: async () => { throw new Error("unused"); }, requestTaskAction: async () => { throw new Error("unused"); }, decideTaskAction: async () => { throw new Error("unused"); }, removeTaskWorktrees: async () => snapshot.tasks[0]!, resumeTask: async () => snapshot.tasks[0]!, listTemplates: async () => [], createTemplate: async (input) => ({ id: "tpl", title: "", kind: null, priority: "normal", projectId: null, createdAt: "2026-01-01T00:00:00.000Z", ...input }), deleteTemplate: async () => [], startComparison: async () => ({ comparisonId: "cmp", tasks: [], errors: [] }), chooseComparisonAttempt: async () => [], refreshPullRequests: async () => ({ pullRequests: [], warnings: [] }),
    saveTaskFile: async () => { throw new Error("unused"); }, saveProjectFile: async () => { throw new Error("unused"); }, getTaskFileRoots: async () => [explorerRoot], listTaskFiles: async (_task, _directory, path = "") => ({ root: explorerRoot, path, entries: [{ name: "README.md", path: "README.md", type: "file", size: 6, change: "modified", changedBelow: 0 }], truncated: false }),
    getTaskChanges: async () => ({ root: explorerRoot, changes: [{ path: "README.md", previousPath: null, kind: "modified", additions: 1, deletions: 1 }], warnings: [] }),
    getTaskFile: async (_task, _directory, path) => ({ root: explorerRoot, path, exists: true, size: 6, binary: false, content: "novo\n", tooLarge: false, change: { path, previousPath: null, kind: "modified", additions: 1, deletions: 1 }, diff: `diff --git a/${path} b/${path}\n--- a/${path}\n+++ b/${path}\n@@ -1 +1 @@\n-velho\n+novo\n`, diffTruncated: false, revision: null, editUnavailable: null }),
    searchTaskFiles: async (_task, _directory, query) => ({ root: explorerRoot, query, paths: ["README.md"], truncated: false }),
    listSkills: async () => [], exportCatalog: async () => ({ blob: new Blob(["zip"]), fileName: "eleazar-catalogo.zip" }), previewCatalogImport: async () => ({ skills: [], agents: [], ignored: [], warnings: [] }),
    importCatalog: async () => ({ skills: { added: [], replaced: [], skipped: [] }, agents: { added: [], replaced: [], skipped: [] }, warnings: [], skillsTotal: 0, agentsTotal: 0 }), previewCatalogUndo: async () => ({ available: false }),
    undoCatalogImport: async () => ({ skills: { removed: 1, restored: 1 }, agents: { removed: 0, restored: 0 } }), createSkill: async () => { throw new Error("unused"); }, updateSkill: async () => { throw new Error("unused"); }, deleteSkill: async () => [],
    listAgents: async () => [], createAgent: async () => { throw new Error("unused"); }, updateAgent: async () => { throw new Error("unused"); }, deleteAgent: async () => [],
    pinTask: async (taskId, pinned) => ({ ...snapshot.tasks[0]!, id: taskId, pinnedAt: pinned ? "2026-01-02T00:00:00.000Z" : null }), deleteTask: async () => undefined,
    ...conversationClient(),
    listTerminals: async () => [], openTerminal: async () => { throw new Error("unused"); }, sendTerminalInput: async () => { throw new Error("unused"); }, closeTerminal: async () => { throw new Error("unused"); }, streamTerminalEvents: async () => true,
    getProjectGitHistory: async () => ({ branch: "main", commits: [] }),
    suggestProjectCommit: async () => { throw new Error("unused"); },
    suggestFileEdit: async () => { throw new Error("unused"); },
    getAutonomy: async () => ({ global: null, project: null, effective: null }),
    saveAutonomy: async () => ({ global: null, project: null, effective: null }),
    getPurposeDefaults: async () => ({ global: {}, project: {} }),
    savePurposeDefaults: async (defaults, id) => id ? { global: {}, project: defaults } : { global: defaults, project: {} },
    previewProjectGit: async () => { throw new Error("unused"); },
    confirmProjectGit: async () => { throw new Error("unused"); },
    getProjectFileRoots: async () => [explorerRoot], listProjectFiles: async (_project, _directory, path = "") => ({ root: explorerRoot, path, entries: [{ name: "package.json", path: "package.json", type: "file", size: 6, change: null, changedBelow: 0 }], truncated: false }),
    getProjectChanges: async () => ({ root: explorerRoot, changes: [], warnings: [] }),
    getProjectFile: async (_project, _directory, path) => ({ root: explorerRoot, path, exists: true, size: 2, binary: false, content: "{}\n", tooLarge: false, change: null, diff: null, diffTruncated: false, revision: null, editUnavailable: null }),
    searchProjectFiles: async (_project, _directory, query) => ({ root: explorerRoot, query, paths: [], truncated: false }) };
}
/** In-memory chat: a conversation whose stream stays open until the page closes it. */
function conversationClient(): Pick<ControlRoomClient, "listConversations" | "createConversation" | "getConversation" | "getConversationSpaceSettings" | "saveConversationSpaceSettings" | "sendConversationMessage" | "streamConversationEvents" | "cancelConversation" | "deleteConversation" | "redirectConversation" | "executeProposal" | "dismissProposal" | "linkProposal"> {
  const at = "2026-01-01T00:00:00.000Z";
  const conversations: Conversation[] = [];
  const settings: Record<ConversationSpace, ConversationSpaceSettings> = {
    code: { space: "code", defaultMode: "coordinator", model: null, activeModel: null, models: [] },
    chat: { space: "chat", defaultMode: "general", model: null, activeModel: "haiku", models: [{ id: "haiku", name: "Haiku" }, { id: "haiku-4-5", name: "Haiku 4.5" }] }
  };
  const messages: ConversationMessage[] = [];
  const message = (conversationId: string, role: "user" | "assistant", mode: ConversationMode, content: string): ConversationMessage =>
    ({ id: `m${messages.length + 1}`, conversationId, role, mode, kind: "text", content, proposals: [], status: "done", error: null, createdAt: at, updatedAt: at });
  return {
    listConversations: async () => [...conversations],
    createConversation: async (input = {}) => { const created: Conversation = { id: `c${conversations.length + 1}`, title: input.title ?? "Nova conversa", space: input.space ?? "code", projectId: input.projectId ?? null, createdAt: at, updatedAt: at }; conversations.push(created); return created; },
    getConversation: async (id) => ({ conversation: conversations.find((item) => item.id === id) ?? { id, title: "Conversa", space: "code", projectId: null, createdAt: at, updatedAt: at }, messages: messages.filter((item) => item.conversationId === id), active: false, lastEventId: null }),
    getConversationSpaceSettings: async (space) => settings[space],
    saveConversationSpaceSettings: async (space, input) => (settings[space] = {
      ...settings[space], ...input, activeModel: input.model ?? settings[space].activeModel
    }),
    sendConversationMessage: async (id, text, mode) => {
      const user = message(id, "user", mode, text); messages.push(user);
      const assistant = message(id, "assistant", mode, mode === "coordinator" ? "Sem propostas." : "Resposta da conversa."); messages.push(assistant);
      return { user, assistant };
    },
    streamConversationEvents: (_id, options) => new Promise<void>((resolve) => options.signal.addEventListener("abort", () => resolve())),
    cancelConversation: async () => undefined, deleteConversation: async () => undefined,
    redirectConversation: async () => { throw new Error("unused"); },
    executeProposal: async () => { throw new Error("unused"); }, dismissProposal: async () => { throw new Error("unused"); }, linkProposal: async () => { throw new Error("unused"); },
  };
}
const explorerRoot = { directoryId: "directory-1", name: "Principal", path: "C:\\Projeto", mode: "direct" as const, branch: null, isGitRepository: true, base: "HEAD" };
