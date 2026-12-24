import { act, cleanup, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";

import type { ControlRoomClient, ExplorerFile, ExplorerRoot } from "../services/contracts.js";
import { FileExplorerPage, fileExplorerHash, fileExplorerRoute, parseDiff, projectExplorerSource } from "./FileExplorerPage.js";
import { syntaxLanguage, SyntaxText } from "./SyntaxText.js";
import { chooseOption } from "../test-utils/chooseOption.js";

afterEach(() => { cleanup(); window.location.hash = ""; });

const worktree: ExplorerRoot = { directoryId: "d1", name: "App", path: "C:\\eleazar\\.eleazar\\worktrees\\t1\\app", mode: "worktree", branch: "eleazar/tarefa-1", isGitRepository: true, base: "abc123" };
const plain: ExplorerRoot = { directoryId: "d2", name: "Docs", path: "C:\\docs", mode: "direct", branch: null, isGitRepository: false, base: null };
function file(path: string, content = "oi\n"): ExplorerFile { return { root: worktree, path, exists: true, size: content.length, binary: false, content, tooLarge: false, change: null, diff: null, diffTruncated: false, revision: "a".repeat(64), editUnavailable: null }; }

function fakeClient(): ControlRoomClient {
  return {
    getProviderStatuses: vi.fn(async () => [
      { label: "Teste", provider: "fake", available: true, supportsToolDenial: true, preferences: { enabled: true } },
      { label: "Incompatível", provider: "unavailable", available: true, preferences: { enabled: true } },
    ]),
    suggestFileEdit: vi.fn(async () => ({ replacement: "Olá", provider: "fake" })),
    getTaskFileRoots: vi.fn(async () => [worktree, plain]),
    getTaskChanges: vi.fn(async (_task: string, directoryId: string) => directoryId === "d1"
      ? { root: worktree, changes: [{ path: "src/novo.ts", previousPath: null, kind: "untracked" as const, additions: null, deletions: null }], warnings: [] }
      : { root: plain, changes: [], warnings: ["Docs nao e um repositorio Git; o explorador mostra os arquivos, mas nao ha diff para comparar."] }),
    listTaskFiles: vi.fn(async (_task: string, directoryId: string, path = "") => path === ""
      ? { root: directoryId === "d1" ? worktree : plain, path, truncated: false, entries: [
        { name: "src", path: "src", type: "directory" as const, size: null, change: null, changedBelow: 1 },
        { name: "leia.md", path: "leia.md", type: "file" as const, size: 3, change: null, changedBelow: 0 }] }
      : { root: worktree, path, truncated: false, entries: [{ name: "novo.ts", path: "src/novo.ts", type: "file" as const, size: 10, change: "untracked" as const, changedBelow: 0 }] }),
    searchTaskFiles: vi.fn(async (_task: string, _directory: string, query: string) => ({ root: worktree, query, paths: ["src/profundo/alvo.ts"], truncated: false })),
    getTaskFile: vi.fn(async (_task: string, _directory: string, path: string) => file(path)),
    saveTaskFile: vi.fn(async (_task: string, _directory: string, path: string, input: { content: string }) => file(path, input.content))
  } as unknown as ControlRoomClient;
}

describe("FileExplorerPage", () => {
  it("envia só a seleção por Ctrl+I e aplica a resposta apenas no rascunho", async () => {
    const client = fakeClient(); const user = userEvent.setup();
    render(<FileExplorerPage client={client} task={undefined} project={undefined} initial={{ taskId: "t1" }} onBack={() => undefined} />);
    await user.click(await screen.findByRole("button", { name: "Editar arquivo" }));
    const editor = screen.getByRole<HTMLTextAreaElement>("textbox", { name: "Editando src/novo.ts" });
    editor.setSelectionRange(0, 2);
    await user.keyboard("{Control>}i{/Control}");
    expect(client.suggestFileEdit).not.toHaveBeenCalled();
    await user.type(screen.getByLabelText("Instrução"), "Cumprimente");
    await chooseOption(user, "Provedor", "fake");
    await user.type(screen.getByLabelText(/Modelo/), "teste");
    await user.click(screen.getByRole("button", { name: "Gerar sugestão" }));
    expect(client.suggestFileEdit).toHaveBeenCalledWith("tasks", "t1", { directoryId: "d1", path: "src/novo.ts",
      revision: "a".repeat(64), selection: "oi", instruction: "Cumprimente", provider: "fake", model: "teste" });
    await user.click(await screen.findByRole("button", { name: "Em linha" }));
    expect(editor).toHaveValue("oi\n");
    await user.click(screen.getByRole("button", { name: "Aceitar no rascunho" }));
    expect(editor).toHaveValue("Olá\n");
    expect(client.saveTaskFile).not.toHaveBeenCalled();
    expect(screen.getByRole("button", { name: /Abrir src\/novo.ts · rascunho/ })).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Cancelar edição" }));
  });

  it("descarta uma sugestão atrasada e impede enviar alterações não salvas", async () => {
    const client = fakeClient(); const user = userEvent.setup();
    let finish!: () => void;
    vi.mocked(client.suggestFileEdit).mockImplementationOnce(() => new Promise((resolve) => {
      finish = () => resolve({ replacement: "tarde", provider: "fake" });
    }));
    render(<FileExplorerPage client={client} task={undefined} project={undefined} initial={{ taskId: "t1" }} onBack={() => undefined} />);
    await user.click(await screen.findByRole("button", { name: "Editar arquivo" }));
    const editor = screen.getByRole<HTMLTextAreaElement>("textbox", { name: "Editando src/novo.ts" });
    editor.setSelectionRange(0, 2);
    await user.click(screen.getByRole("button", { name: "Editar com IA" }));
    await user.type(screen.getByLabelText("Instrução"), "Teste");
    await user.click(screen.getByRole("button", { name: "Gerar sugestão" }));
    await user.clear(editor); await user.type(editor, "local");
    await act(async () => finish());
    expect(screen.queryByRole("button", { name: "Aceitar no rascunho" })).toBeNull();
    editor.select();
    await user.click(screen.getByRole("button", { name: "Editar com IA" }));
    expect(screen.getByRole("alert")).toHaveTextContent("versão salva");
    expect(client.suggestFileEdit).toHaveBeenCalledTimes(1);
    await user.click(screen.getByRole("button", { name: "Cancelar edição" }));
  });
  it("edita com foco, salva por Ctrl+S e atualiza as alterações", async () => {
    const client = fakeClient(); const user = userEvent.setup();
    render(<FileExplorerPage client={client} task={undefined} project={undefined} initial={{ taskId: "t1" }} onBack={() => undefined} />);
    await user.click(await screen.findByRole("button", { name: "Editar arquivo" }));
    const editor = screen.getByRole("textbox", { name: "Editando src/novo.ts" });
    expect(editor).toHaveFocus();
    await user.clear(editor); await user.type(editor, "const teste = 2;{Enter}");
    await user.keyboard("{Control>}s{/Control}");
    expect(await screen.findByRole("status")).toHaveTextContent("Arquivo salvo");
    expect(client.saveTaskFile).toHaveBeenCalledWith("t1", "d1", "src/novo.ts", { content: "const teste = 2;\n", revision: "a".repeat(64) });
    expect(screen.getByRole("region", { name: "Conteúdo do arquivo" })).toHaveTextContent("const teste = 2;");
    expect(client.getTaskChanges).toHaveBeenCalledTimes(2);
  });

  it("mantém e permite copiar o rascunho após conflito; cancelar é explícito", async () => {
    const client = fakeClient(); const user = userEvent.setup();
    vi.mocked(client.saveTaskFile).mockRejectedValue(new Error("O arquivo mudou; copie o rascunho e recarregue."));
    render(<FileExplorerPage client={client} task={undefined} project={undefined} initial={{ taskId: "t1" }} onBack={() => undefined} />);
    await user.click(await screen.findByRole("button", { name: "Editar arquivo" }));
    const editor = screen.getByRole("textbox", { name: "Editando src/novo.ts" });
    await user.clear(editor); await user.type(editor, "rascunho");
    const unloading = new Event("beforeunload", { cancelable: true }); window.dispatchEvent(unloading); expect(unloading.defaultPrevented).toBe(true);
    await user.click(screen.getByRole("button", { name: "Salvar" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("O arquivo mudou"); expect(editor).toHaveValue("rascunho");
    const copy = vi.spyOn(navigator.clipboard, "writeText");
    await user.click(screen.getByRole("button", { name: "Copiar rascunho" })); expect(copy).toHaveBeenCalledWith("rascunho");
    await user.click(screen.getByRole("button", { name: "Cancelar edição" }));
    expect(screen.queryByRole("textbox", { name: "Editando src/novo.ts" })).not.toBeInTheDocument();
    const clean = new Event("beforeunload", { cancelable: true }); window.dispatchEvent(clean); expect(clean.defaultPrevented).toBe(false);
  });

  it("recupera o rascunho ao navegar para outro arquivo e ao reabrir a página", async () => {
    const client = fakeClient(); const user = userEvent.setup();
    const props = { client, task: undefined, project: undefined, initial: { taskId: "t1" }, onBack: () => undefined };
    const first = render(<FileExplorerPage {...props} />);
    await user.click(await screen.findByRole("button", { name: "Editar arquivo" }));
    await user.type(screen.getByRole("textbox", { name: "Editando src/novo.ts" }), "rascunho preservado");
    await user.click(screen.getByRole("tab", { name: "Todos os arquivos" }));
    await user.click(within(screen.getByRole("tree")).getByRole("button", { name: "leia.md" }));
    expect(await screen.findByRole("button", { name: "Editar arquivo" })).toBeInTheDocument();
    const tabs = screen.getByRole("group", { name: "Arquivos abertos" });
    await user.click(within(tabs).getByRole("button", { name: /Abrir src\/novo.ts · rascunho/ }));
    expect(await screen.findByRole("textbox", { name: "Editando src/novo.ts" })).toHaveValue("oi\nrascunho preservado");
    await user.click(within(tabs).getByRole("button", { name: "Fechar aba leia.md" }));
    expect(within(tabs).queryByRole("button", { name: "Abrir leia.md" })).toBeNull();
    first.unmount();
    render(<FileExplorerPage {...props} />);
    expect(await screen.findByRole("textbox", { name: "Editando src/novo.ts" })).toHaveValue("oi\nrascunho preservado");
    await user.click(screen.getByRole("button", { name: "Cancelar edição" }));
  });

  it("mantém a edição aberta se a atualização de leitura falha", async () => {
    const client = fakeClient(); const user = userEvent.setup();
    render(<FileExplorerPage client={client} task={undefined} project={undefined} initial={{ taskId: "t1" }} onBack={() => undefined} />);
    await user.click(await screen.findByRole("button", { name: "Editar arquivo" }));
    await user.type(screen.getByRole("textbox", { name: "Editando src/novo.ts" }), "rascunho");
    vi.mocked(client.getTaskFile).mockRejectedValueOnce(new Error("Leitura temporariamente indisponível"));
    await user.click(screen.getByRole("button", { name: "Atualizar" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("Leitura temporariamente indisponível");
    expect(screen.getByRole("textbox", { name: "Editando src/novo.ts" })).toHaveValue("oi\nrascunho");
    await user.click(screen.getByRole("button", { name: "Cancelar edição" }));
  });

  it("não troca o arquivo selecionado quando um save anterior termina depois da navegação", async () => {
    const client = fakeClient(); const user = userEvent.setup(); let finish!: (file: ExplorerFile) => void;
    vi.mocked(client.saveTaskFile).mockImplementation(() => new Promise((resolve) => { finish = resolve; }));
    render(<FileExplorerPage client={client} task={undefined} project={undefined} initial={{ taskId: "t1" }} onBack={() => undefined} />);
    await user.click(await screen.findByRole("button", { name: "Editar arquivo" }));
    await user.type(screen.getByRole("textbox", { name: "Editando src/novo.ts" }), "alterado");
    await user.click(screen.getByRole("button", { name: "Salvar" }));
    await user.click(screen.getByRole("tab", { name: "Todos os arquivos" }));
    await user.click(within(screen.getByRole("tree")).getByRole("button", { name: "leia.md" }));
    await screen.findByRole("button", { name: "Editar arquivo" });
    await act(async () => { finish(file("src/novo.ts", "salvo anteriormente")); });
    expect(screen.getByRole("region", { name: "Conteúdo do arquivo" })).toHaveTextContent("oi");
    expect(screen.getByTitle("leia.md")).toBeInTheDocument();
    expect(screen.queryByText("salvo anteriormente")).not.toBeInTheDocument();
  });

  it("usa o mesmo editor para os arquivos do projeto", async () => {
    const client = fakeClient(); const user = userEvent.setup();
    client.getProjectFileRoots = async () => [worktree]; client.listProjectFiles = vi.fn(async (_id, _directory, path = "") => ({ root: worktree, path, entries: [], truncated: false }));
    client.getProjectChanges = async () => ({ root: worktree, changes: [], warnings: [] }); client.getProjectFile = async (_id, _directory, path) => file(path);
    client.saveProjectFile = vi.fn(async (_id, _directory, path, input) => file(path, input.content));
    client.searchProjectFiles = async (_id, _directory, query) => ({ root: worktree, query, paths: [], truncated: false });
    render(<FileExplorerPage client={client} source={projectExplorerSource(client, "p1")} task={undefined} project={undefined} initial={{ taskId: "p1", directoryId: "d1", path: "a.php" }} onBack={() => undefined} />);
    await user.click(await screen.findByRole("button", { name: "Editar arquivo" }));
    await user.type(screen.getByRole("textbox", { name: "Editando a.php" }), "texto"); await user.click(screen.getByRole("button", { name: "Salvar" }));
    expect(await screen.findByRole("status")).toHaveTextContent("Arquivo salvo"); expect(client.saveProjectFile).toHaveBeenCalledWith("p1", "d1", "a.php", expect.objectContaining({ content: "oi\ntexto" }));
    expect(client.saveTaskFile).not.toHaveBeenCalled();
  });

  it("cria arquivo na Área com caminho relativo e revisão nula", async () => {
    const user = userEvent.setup();
    const root: ExplorerRoot = { ...worktree, path: "C:\\project\\apps\\ui", areaId: "a1", mode: "direct" };
    const client = fakeClient();
    client.getAutonomy = vi.fn(async () => ({ global: null, project: null, area: null, effective: null }));
    client.getProjectFileRoots = vi.fn(async () => [root]);
    client.getProjectChanges = vi.fn(async () => ({ root, changes: [], warnings: [] }));
    client.listProjectFiles = vi.fn(async (_id, _directory, path = "") => ({ root, path, entries: [], truncated: false }));
    client.getProjectFile = vi.fn(async (_id, _directory, path) => ({ ...file(path), root }));
    client.saveProjectFile = vi.fn(async (_id, _directory, path, input) => ({ ...file(path, input.content), root }));
    const project = { id: "p1", name: "Projeto", path: "C:/project", directories: [] } as unknown as import("../services/contracts.js").Project;
    render(<FileExplorerPage client={client} source={projectExplorerSource(client, "p1", "a1")} task={undefined} project={project}
      initial={{ taskId: "p1", directoryId: "d1", areaId: "a1" }} onBack={() => undefined} />);
    await user.type(await screen.findByRole("textbox", { name: "Caminho do novo arquivo" }), "src/novo.ts");
    await user.click(screen.getByRole("button", { name: "Criar no editor" }));
    await user.click(screen.getByRole("button", { name: "Criar arquivo" }));
    await user.type(screen.getByRole("textbox", { name: "Editando src/novo.ts" }), "conteúdo");
    await user.click(screen.getByRole("button", { name: "Criar arquivo" }));
    expect(client.saveProjectFile).toHaveBeenCalledWith("p1", "d1", "src/novo.ts", { content: "conteúdo", revision: null }, "a1");
  });

  it("pede revisão para ler e salvar um arquivo protegido da Área", async () => {
    const user = userEvent.setup();
    vi.spyOn(window, "confirm").mockReturnValue(true);
    const root: ExplorerRoot = { ...worktree, path: "C:\\project\\apps\\ui", areaId: "a1", mode: "direct" };
    const client = fakeClient();
    client.getAutonomy = vi.fn(async () => ({ global: null, project: null, area: null,
      effective: { profile: "advanced" as const, rules: { read: "ask" as const, create: "ask" as const, edit: "ask" as const }, paths: [] } }));
    client.getProjectFileRoots = vi.fn(async () => [root]);
    client.getProjectChanges = vi.fn(async () => ({ root, changes: [], warnings: [] }));
    client.listProjectFiles = vi.fn(async (_id, _directory, path = "") => ({ root, path, entries: [], truncated: false }));
    client.getProjectFile = vi.fn(async (_id, _directory, path) => ({ ...file(path), root }));
    client.saveProjectFile = vi.fn(async (_id, _directory, path, input) => ({ ...file(path, input.content), root }));
    const project = { id: "p1", name: "Projeto", path: "C:/project", directories: [] } as unknown as import("../services/contracts.js").Project;
    render(<FileExplorerPage client={client} source={projectExplorerSource(client, "p1", "a1")} task={undefined} project={project}
      initial={{ taskId: "p1", directoryId: "d1", areaId: "a1", path: "index.ts" }} onBack={() => undefined} />);
    expect(await screen.findByText("Este arquivo exige revisão antes da leitura.")).toBeInTheDocument();
    expect(client.getProjectFile).not.toHaveBeenCalled();
    await user.click(screen.getByRole("button", { name: "Autorizar leitura" }));
    expect(await screen.findByRole("button", { name: "Editar arquivo" })).toBeEnabled();
    expect(client.getProjectFile).toHaveBeenCalledWith("p1", "d1", "index.ts", "a1", true);
    await user.click(screen.getByRole("button", { name: "Editar arquivo" }));
    await user.type(screen.getByRole("textbox", { name: "Editando index.ts" }), " mais");
    await user.click(screen.getByRole("button", { name: "Salvar" }));
    expect(client.saveProjectFile).toHaveBeenCalledWith("p1", "d1", "index.ts", { content: "oi\n mais", revision: "a".repeat(64), reviewed: true }, "a1");
    vi.mocked(window.confirm).mockRestore();
  });

  it("seleciona a linguagem pela extensão do nome e renderiza HTML como texto seguro", () => {
    for (const path of ["constructor", "x.constructor", "x.__proto__", "folder.ts/file", "semextensão"]) expect(syntaxLanguage(path)).toBe("Texto simples");
    for (const [ext, language] of [["ts", "TypeScript"], ["js", "JavaScript"], ["json", "JSON"], ["html", "HTML"], ["css", "CSS"], ["php", "PHP"], ["py", "Python"]]) expect(syntaxLanguage(`a.${ext}`)).toBe(language);
    const { container } = render(<SyntaxText text={'<img src="x" onerror="alert(1)">'} path="a.html" />);
    expect(container.querySelector("img")).toBeNull(); expect(container.textContent).toBe('<img src="x" onerror="alert(1)">'); expect(container.querySelector(".syntax-tag")).not.toBeNull();
  });
  it("navega pela arvore completa, abre o conteudo e troca de diretorio", async () => {
    const client = fakeClient();
    const user = userEvent.setup();
    render(<FileExplorerPage client={client} task={undefined} project={undefined} initial={{ taskId: "t1" }} onBack={() => undefined} />);
    expect(await screen.findByRole("button", { name: /novo\.ts/ })).toBeInTheDocument();
    expect(screen.getByText(/cópia separada na branch/)).toBeInTheDocument();

    await user.click(screen.getByRole("tab", { name: "Todos os arquivos" }));
    const tree = screen.getByRole("tree");
    // The first change opened by itself, so the tree reveals its folder.
    expect(await within(tree).findByRole("button", { name: /novo\.ts/ })).toBeInTheDocument();
    expect(client.listTaskFiles).toHaveBeenCalledWith("t1", "d1", "src");

    await user.click(within(tree).getByRole("button", { name: /leia\.md/ }));
    expect(await screen.findByRole("region", { name: "Conteúdo do arquivo" })).toHaveTextContent("oi");
    expect(screen.getByRole("button", { name: /Diff/ })).toBeDisabled();

    await user.click(screen.getByRole("button", { name: "Docs" }));
    expect(await screen.findByText(/nao e um repositorio Git/)).toBeInTheDocument();
    expect(client.getTaskChanges).toHaveBeenLastCalledWith("t1", "d2");
  });

  it("busca um arquivo no projeto inteiro e abre o resultado", async () => {
    const client = fakeClient();
    const user = userEvent.setup();
    render(<FileExplorerPage client={client} task={undefined} project={undefined} initial={{ taskId: "t1" }} onBack={() => undefined} />);
    await user.click(await screen.findByRole("tab", { name: "Todos os arquivos" }));
    await user.type(screen.getByRole("searchbox", { name: "Buscar arquivo no projeto" }), "alvo");
    const results = await screen.findByRole("list", { name: "Resultados da busca" });
    await user.click(await within(results).findByRole("button", { name: /alvo\.ts/ }));
    expect(client.searchTaskFiles).toHaveBeenLastCalledWith("t1", "d1", "alvo");
    expect(client.getTaskFile).toHaveBeenLastCalledWith("t1", "d1", "src/profundo/alvo.ts");
  });

  it("le e escreve a rota do explorador", () => {
    expect(fileExplorerRoute("#/tasks/t%201/files?directory=d1&path=src%2Fa.ts")).toEqual({ taskId: "t 1", directoryId: "d1", path: "src/a.ts" });
    expect(fileExplorerRoute("#/tasks/t1")).toBeNull();
    expect(fileExplorerHash("t 1", { directoryId: "d1", path: "src/a.ts" })).toBe("#/tasks/t%201/files?directory=d1&path=src%2Fa.ts");
  });

  it("numera as linhas antigas e novas do diff", () => {
    const rows = parseDiff("diff --git a/a b/a\nindex 1..2\n--- a/a\n+++ b/a\n@@ -2,3 +2,3 @@ titulo\n linha\n-velha\n+nova\n\\ No newline at end of file\n");
    expect(rows.map((row) => [row.kind, row.oldNumber, row.newNumber, row.text])).toEqual([
      ["hunk", null, null, "@@ -2,3 +2,3 @@ titulo"], ["context", 2, 2, "linha"], ["del", 3, null, "velha"], ["add", null, 3, "nova"], ["meta", null, null, "\\ No newline at end of file"]
    ]);
  });
});
