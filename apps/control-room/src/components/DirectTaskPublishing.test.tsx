import { cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, expect, it, vi } from "vitest";
import type { ControlRoomClient, DirectPublishingDirectory, Task, TaskOutboundAction } from "../services/contracts.js";
import { DirectTaskPublishing } from "./DirectTaskPublishing.js";

afterEach(cleanup);
const task = { id: "t", projectId: "p", title: "Direto", status: "completed", usesWorktree: false } as Task;
const directory: DirectPublishingDirectory = { directoryId: "d", directoryName: "API", path: "C:/Projeto/API", branch: "fix/seleção", remote: "C:/remote.git", files: ["novo [a] ç.txt", "alheio.txt"] };
const completed: TaskOutboundAction = { id: "a", taskId: "t", kind: "commit", status: "completed", title: "x", body: null, targets: [{ ...directory, changedFiles: 1, commitsAhead: 0, files: [directory.files[0]!] }], result: "commit abc", requestedBy: "op", createdAt: "now", decidedAt: "now", finishedAt: "now" };
const client = (items: DirectPublishingDirectory[]) => ({ getDirectPublishing: vi.fn(async () => items) }) as unknown as ControlRoomClient;

it("requires explicit files, reuses the assistant with the actual branch and offers a separate push after success", async () => {
  const user = userEvent.setup(); const onRequest = vi.fn(); const onDecide = vi.fn();
  const props = { task, actions: [] as TaskOutboundAction[], client: client([directory]), busy: false, locked: false, onRequest, onDecide };
  const view = render(<DirectTaskPublishing {...props} />);
  await waitFor(() => expect(screen.getByRole("button", { name: "Commit" })).toBeDisabled());
  expect(screen.getAllByRole("checkbox").every((item) => !(item as HTMLInputElement).checked)).toBe(true);
  expect(screen.getByRole("button", { name: "Enviar branch" })).toBeDisabled();
  await user.click(screen.getByRole("checkbox", { name: directory.files[0]! }));
  await user.click(screen.getByRole("button", { name: "Commit" }));
  expect(screen.getByText("1 arquivo(s) no commit")).toBeInTheDocument();
  expect(screen.getByText("Na própria pasta: o commit entra na branch atual da pasta, sem pull request pelo Eleazar.")).toBeInTheDocument();
  await user.click(screen.getByRole("button", { name: "Montar passo a passo" }));
  await user.click(screen.getByRole("button", { name: "Continuar" }));
  await user.click(screen.getByRole("button", { name: "Continuar" }));
  await user.type(screen.getByLabelText("Resumo"), "preserva seleção");
  await user.click(screen.getByRole("button", { name: "Continuar" }));
  await user.click(screen.getByRole("button", { name: "Revisar mensagem" }));
  expect(screen.getByLabelText("Mensagem montada")).toHaveTextContent("Branch: fix/seleção");
  await user.click(screen.getByRole("button", { name: "Usar esta mensagem" }));
  await user.click(screen.getByRole("button", { name: "Fazer commit" }));
  expect(onRequest).toHaveBeenCalledWith(expect.objectContaining({ kind: "commit", expectedBranch: directory.branch, files: [directory.files[0]], title: "✨ feat: preserva seleção" }));
  expect(onRequest.mock.calls[0]![0]).not.toHaveProperty("directoryId");
  expect(onDecide).not.toHaveBeenCalled();
  view.rerender(<DirectTaskPublishing {...props} actions={[{ ...completed, status: "pending" }]} />);
  await waitFor(() => expect(screen.getByRole("button", { name: "Aprovar e executar" })).toBeEnabled());
  await user.click(screen.getByRole("button", { name: "Aprovar e executar" }));
  expect(onDecide).toHaveBeenCalledWith("a", "approve");
  view.rerender(<DirectTaskPublishing {...props} actions={[completed]} />);
  await waitFor(() => expect(screen.getByRole("button", { name: "Enviar a branch…" })).toBeEnabled());
  await user.click(screen.getByRole("button", { name: "Enviar a branch…" }));
  await user.click(screen.getByRole("button", { name: "Enviar agora" }));
  expect(onRequest).toHaveBeenLastCalledWith({ kind: "push", expectedBranch: directory.branch });
  expect(screen.queryByRole("button", { name: "Abrir pull request" })).not.toBeInTheDocument();
});

it("keeps rejection available if Git becomes unavailable after registration", async () => {
  const onDecide = vi.fn();
  render(<DirectTaskPublishing task={task} actions={[{ ...completed, status: "pending" }]} client={client([{ ...directory, branch: "", files: [], error: "HEAD destacado" }])} busy={false} locked={false} onRequest={vi.fn()} onDecide={onDecide} />);
  expect(await screen.findByRole("alert")).toHaveTextContent("HEAD destacado");
  await waitFor(() => expect(screen.getByRole("button", { name: "Rejeitar" })).toBeEnabled());
  expect(screen.getByRole("button", { name: "Aprovar e executar" })).toBeDisabled();
  await userEvent.click(screen.getByRole("button", { name: "Rejeitar" }));
  expect(onDecide).toHaveBeenCalledWith("a", "reject");
});

it("uses the task's primary root without a folder selector or another directory's push", async () => {
  const second = { ...directory, directoryId: "web", directoryName: "Web", branch: "web/branch" };
  render(<DirectTaskPublishing task={{ ...task, targetDirectoryId: "web" }} actions={[completed]} client={client([directory, second])} busy={false} locked={false} onRequest={vi.fn()} onDecide={vi.fn()} />);
  await screen.findByText("web/branch", { selector: ".task-publishing-branch code" });
  expect(screen.queryByRole("combobox")).not.toBeInTheDocument();
  expect(screen.queryByRole("button", { name: "Revisar push" })).not.toBeInTheDocument();
  expect(screen.getByText("web/branch", { selector: ".task-publishing-branch code" })).toBeInTheDocument();
});

it("shows a recoverable API error and reloads the registered root on retry", async () => {
  const getDirectPublishing = vi.fn().mockRejectedValueOnce(new Error("A API local do Eleazar está desatualizada. Reinicie o Eleazar e tente novamente.")).mockResolvedValue([directory]);
  const controlled = { getDirectPublishing } as unknown as ControlRoomClient;
  render(<DirectTaskPublishing task={task} actions={[]} client={controlled} busy={false} locked={false} onRequest={vi.fn()} onDecide={vi.fn()} />);
  expect(await screen.findByRole("alert")).toHaveTextContent("API local do Eleazar está desatualizada");
  await userEvent.click(screen.getByRole("button", { name: "Tentar novamente" }));
  await screen.findByText(directory.path);
  expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  expect(screen.queryByRole("combobox")).not.toBeInTheDocument();
  expect(screen.getByRole("button", { name: "Commit" })).toBeDisabled();
});
