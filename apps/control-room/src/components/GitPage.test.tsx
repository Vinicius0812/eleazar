import { act, cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, expect, it, vi } from "vitest";
import type { ControlRoomClient, GitPreview, Project } from "../services/contracts.js";
import { GitPage, gitHash, gitRoute } from "./GitPage.js";

afterEach(cleanup);
const directory = { id: "d", name: "Pasta", path: "/p", createdAt: "", isGitRepository: true };
const project: Project = { id: "p", name: "Projeto", path: "/p", directories: [directory], createdAt: "", isolation: "direct" };
const commit: GitPreview = { kind: "commit", id: "c", files: ["old", "new"], title: "Refatora", body: "Descrição",
  head: "123abc", branch: "main", remote: null, commits: 0 };
const push: GitPreview = { ...commit, kind: "push", id: "p1", remote: "origin", files: [], commits: 3, newBranch: true };

function setup(clean = false) {
  const api = {
    getProjectGitHistory: vi.fn().mockResolvedValue({ branch: "main", commits: [
      { hash: "123abc", subject: "Inicial", author: "Ana", date: "2026-01-01T00:00:00Z" },
    ] }),
    getProjectChanges: vi.fn().mockResolvedValue({ warnings: [], root: { branch: "main" }, changes: clean ? [] : [
      { path: "new", previousPath: "old", kind: "renamed", additions: 1, deletions: 1 },
      { path: "other", previousPath: null, kind: "modified", additions: 1, deletions: 0 },
    ] }),
    suggestProjectCommit: vi.fn().mockResolvedValue({ provider: "fake", draft: { type: "fix", summary: "corrige", scope: "", details: [] } }),
    previewProjectGit: vi.fn(),
    confirmProjectGit: vi.fn().mockResolvedValueOnce({ result: "Salvo" }).mockResolvedValue({ result: "Enviado" }),
  };
  const view = (revision: number) => <GitPage client={api as unknown as ControlRoomClient} projects={[project]} revision={revision} />;
  const { rerender } = render(view(0));
  const user = userEvent.setup();
  const click = async (name: string) => user.click(await screen.findByRole("button", { name }));
  return { api, user, click, reload: () => rerender(view(1)) };
}

it("groups rename paths, suggests only on demand and requires separate approval for push", async () => {
  const { api, user, click } = setup();
  api.previewProjectGit.mockResolvedValueOnce(commit).mockResolvedValueOnce(push);
  await user.click(await screen.findByRole("checkbox", { name: /Selecionar todos/ }));
  await user.click(screen.getByRole("checkbox", { name: "Selecionar other" }));
  await click("Commit e push");
  expect(api.suggestProjectCommit).not.toHaveBeenCalled();
  await user.type(screen.getByLabelText(/Contexto para a IA/), "migração");
  await click("Sugerir com IA");
  expect(api.suggestProjectCommit).toHaveBeenCalledWith("p", { directoryId: "d", files: ["old", "new"], context: "migração" });
  const title = screen.getByLabelText("Título");
  expect(title).toHaveValue("🐛 fix: corrige");
  await user.clear(title);
  await user.type(title, "Refatora");
  await user.clear(screen.getByLabelText(/Descrição/));
  await user.type(screen.getByLabelText(/Descrição/), "Descrição");
  await click("Revisar commit");
  expect(api.previewProjectGit).toHaveBeenCalledWith("p", { directoryId: "d", kind: "commit", files: ["old", "new"], title: "Refatora", body: "Descrição" });
  expect(screen.getByText("old")).toBeInTheDocument();
  expect(api.confirmProjectGit).not.toHaveBeenCalled();
  await click("Confirmar commit");
  expect(api.confirmProjectGit).toHaveBeenCalledWith("p", { directoryId: "d", id: "c" });
  expect(api.previewProjectGit).toHaveBeenLastCalledWith("p", { directoryId: "d", kind: "push" });
  expect(await screen.findByText("origin")).toBeInTheDocument();
  expect(screen.getByText(/3 commits serão enviados/)).toBeInTheDocument();
  expect(screen.getByText(/O push criará/)).toBeInTheDocument();
  expect(api.confirmProjectGit).toHaveBeenCalledTimes(1);
  await click("Confirmar push");
  expect(api.confirmProjectGit).toHaveBeenLastCalledWith("p", { directoryId: "d", id: "p1" });
  expect(await screen.findByText("Enviado")).toBeInTheDocument();
  expect(api.getProjectChanges).toHaveBeenCalledTimes(3);
});

it("permits push on a clean folder, supports cancel and ignores stale previews", async () => {
  const { api, click, reload } = setup(true);
  api.previewProjectGit.mockResolvedValueOnce(push);
  await screen.findByText("Nenhuma alteração local encontrada.");
  await click("Push");
  await click("Cancelar");
  expect(api.confirmProjectGit).not.toHaveBeenCalled();
  let finish!: (value: GitPreview) => void;
  api.previewProjectGit.mockReturnValueOnce(new Promise((resolve) => { finish = resolve; }));
  await click("Push");
  reload();
  await act(async () => finish(push));
  expect(screen.queryByRole("button", { name: "Confirmar push" })).toBeNull();
});

it("keeps the manual message when confirmation fails and requires another review", async () => {
  const { api, user, click } = setup();
  api.previewProjectGit.mockResolvedValueOnce(commit);
  api.confirmProjectGit.mockReset().mockRejectedValueOnce(new Error("Branch alterada"));
  await user.click(await screen.findByRole("checkbox", { name: "Selecionar new" }));
  await click("Commit");
  await user.type(screen.getByLabelText("Título"), "Refatora");
  await click("Revisar commit");
  await click("Confirmar commit");
  expect(await screen.findByRole("alert")).toHaveTextContent("Branch alterada");
  expect(screen.getByLabelText("Título")).toHaveValue("Refatora");
  expect(api.suggestProjectCommit).not.toHaveBeenCalled();
  expect(screen.queryByRole("button", { name: "Confirmar commit" })).toBeNull();
});

it("opens an Area directly, scopes commit requests and reveals the branch PR on demand", async () => {
  window.location.hash = gitHash("p", "d", "a1");
  expect(gitRoute(window.location.hash)).toEqual({ projectId: "p", directoryId: "d", areaId: "a1" });
  const user = userEvent.setup();
  const api = {
    listProjectAreas: vi.fn(async () => [{ id: "a1", projectId: "p", directoryId: "d", name: "Interface", path: "apps/ui" }]),
    getProjectGitHistory: vi.fn(async () => ({ branch: "feature", commits: [{ hash: "abc", subject: "Base", author: "Ana", date: "2026-01-01T00:00:00Z" }] })),
    getProjectChanges: vi.fn(async () => ({ root: { branch: "feature" }, warnings: [], changes: [{ path: "index.ts", previousPath: null, kind: "modified", additions: 1, deletions: 0 }] })),
    previewProjectGit: vi.fn(async () => ({ ...commit, files: ["index.ts"] })),
    confirmProjectGit: vi.fn(async () => ({ result: "Feito" })),
    listAreaReviews: vi.fn(async () => [{ conversationId: "c1", coordinationId: "k1", runId: "r1", subtaskId: "s1", title: "Validação", executor: { provider: "claude", model: "a" },
      review: { reviewer: { provider: "claude", model: "b" }, status: "done", state: "stale", files: [{ path: "index.ts", kind: "modified", before: "x", after: "y" }], excluded: [], decisions: [], opinion: null } }]),
    getProjectAreaPullRequest: vi.fn(async () => ({ branch: "feature", pullRequest: { number: 42, url: "https://example.com/pull/42", state: "open", isDraft: false } })),
  } as unknown as ControlRoomClient;
  render(<GitPage client={api} projects={[project]} revision={0} />);
  expect(await screen.findByText(/caminhos relativos a/)).toHaveTextContent("apps/ui");
  await waitFor(() => expect(api.getProjectChanges).toHaveBeenCalledWith("p", "d", "a1"));
  expect(await screen.findByText("Validação: obsoleto")).toBeInTheDocument();
  expect(api.listAreaReviews).toHaveBeenCalledWith("p", "a1");
  await user.click(await screen.findByRole("checkbox", { name: "Selecionar index.ts" }));
  await user.click(screen.getByRole("button", { name: "Commit" }));
  await user.type(screen.getByLabelText("Título"), "Atualiza interface");
  await user.click(screen.getByRole("button", { name: "Revisar commit" }));
  expect(api.previewProjectGit).toHaveBeenCalledWith("p", { directoryId: "d", kind: "commit", files: ["index.ts"], title: "Atualiza interface", body: "" }, "a1");
  expect(api.getProjectAreaPullRequest).not.toHaveBeenCalled();
  await user.click(screen.getByRole("button", { name: "Consultar PR da branch" }));
  expect(await screen.findByRole("link", { name: "Abrir no navegador" })).toHaveAttribute("href", "https://example.com/pull/42");
});
