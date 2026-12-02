import { cleanup, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";

import { TaskFollowUp } from "./TaskFollowUp.js";
import { TaskPublishing } from "./TaskPublishing.js";
import type { Task, TaskOutboundAction } from "../services/contracts.js";

afterEach(cleanup);

const at = "2026-01-01T00:00:00.000Z";
const task: Task = { id: "task-1", projectId: "p", targetDirectoryId: "d", directoryIds: ["d"], usesWorktree: true, title: "T", prompt: "P", priority: "normal", status: "completed", kind: "implementation", worktreePath: "C:\\wt\\task-1", branch: "eleazar/t-task1", createdAt: at, updatedAt: at };
const action = (over: Partial<TaskOutboundAction> = {}): TaskOutboundAction => ({ id: "action-1", taskId: "task-1", kind: "commit", status: "pending", title: "Adiciona nota", body: null,
  targets: [{ directoryId: "d", directoryName: "API", branch: "eleazar/t-task1", remote: null, changedFiles: 2, files: ["a.ts", "b.ts"], commitsAhead: 0 }],
  result: null, requestedBy: "local-operator", createdAt: at, decidedAt: null, finishedAt: null, ...over });
const handlers = () => ({ onRequest: vi.fn(), onDecide: vi.fn(), onRemoveWorktree: vi.fn() });

describe("TaskPublishing", () => {
  it("registra um commit apenas com mensagem e não executa nada antes da aprovação", async () => {
    const on = handlers();
    render(<TaskPublishing task={task} actions={[]} busy={false} locked={false} {...on} />);
    expect(screen.getByText("eleazar/t-task1")).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "Commit" }));
    await userEvent.click(screen.getByRole("button", { name: "Montar passo a passo" }));
    expect(screen.getByLabelText("Tipo")).toHaveFocus();
    await userEvent.selectOptions(screen.getByLabelText("Tipo"), "docs");
    await userEvent.click(screen.getByRole("button", { name: "Continuar" }));
    expect(screen.getByLabelText("Escopo (opcional)")).toHaveFocus();
    await userEvent.type(screen.getByLabelText("Escopo (opcional)"), "(inválido)");
    expect(screen.getByRole("button", { name: "Continuar" })).toBeDisabled();
    expect(screen.getByRole("alert")).toHaveTextContent("sem parênteses");
    await userEvent.clear(screen.getByLabelText("Escopo (opcional)"));
    await userEvent.type(screen.getByLabelText("Escopo (opcional)"), "readme");
    await userEvent.click(screen.getByRole("button", { name: "Continuar" }));
    await userEvent.type(screen.getByLabelText("Resumo"), "Adiciona nota");
    await userEvent.click(screen.getByRole("button", { name: "Voltar" }));
    expect(screen.getByLabelText("Escopo (opcional)")).toHaveValue("readme");
    expect(screen.getByLabelText("Escopo (opcional)")).toHaveFocus();
    await userEvent.click(screen.getByRole("button", { name: "Continuar" }));
    expect(screen.getByLabelText("Resumo")).toHaveValue("Adiciona nota");
    await userEvent.click(screen.getByRole("button", { name: "Continuar" }));
    await userEvent.type(screen.getByLabelText("Detalhes (um por linha, até 12)"), "Explica uso");
    await userEvent.click(screen.getByRole("button", { name: "Revisar mensagem" }));
    const preview = screen.getByLabelText("Mensagem do commit").textContent!;
    await userEvent.click(screen.getByRole("button", { name: "Revisar antes de executar" }));
    expect(on.onRequest).toHaveBeenCalledWith({ kind: "commit", title: "📝 docs(readme): Adiciona nota", body: expect.stringMatching(/^- Explica uso\n\n\[.+\] Branch: eleazar\/t-task1$/) });
    expect(preview).toBe([on.onRequest.mock.calls[0]![0].title, on.onRequest.mock.calls[0]![0].body].join("\n\n"));
    expect(on.onDecide).not.toHaveBeenCalled();
  });

  it("only requests a suggestion after a click, supports editing and retains the draft after registration fails", async () => {
    const on = handlers();
    on.onRequest.mockImplementation(() => { throw new Error("Falha ao registrar"); });
    const onSuggest = vi.fn(async () => ({ provider: "fake", draft: { type: "fix", scope: "PHP 8.5", summary: "remove funções descontinuadas", details: ["Atualiza testes"] } }));
    render(<TaskPublishing task={task} actions={[]} busy={false} locked={false} {...on} onSuggest={onSuggest} />);
    await userEvent.click(screen.getByRole("button", { name: "Commit" }));
    expect(onSuggest).not.toHaveBeenCalled();
    expect(screen.getByText(/título da tarefa e estatísticas resumidas/)).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "Sugerir mensagem completa" }));
    expect(screen.getByLabelText("Mensagem do commit")).toHaveTextContent("🐛 fix(PHP 8.5): remove funções descontinuadas");
    expect(on.onRequest).not.toHaveBeenCalled();
    await userEvent.click(screen.getByRole("button", { name: "Editar mensagem por etapas" }));
    expect(screen.getByLabelText("Tipo")).toHaveValue("fix");
    await userEvent.click(screen.getByRole("button", { name: "Continuar" }));
    await userEvent.click(screen.getByRole("button", { name: "Continuar" }));
    await userEvent.clear(screen.getByLabelText("Resumo"));
    await userEvent.type(screen.getByLabelText("Resumo"), "corrige compatibilidade");
    await userEvent.click(screen.getByRole("button", { name: "Continuar" }));
    await userEvent.click(screen.getByRole("button", { name: "Revisar mensagem" }));
    await userEvent.click(screen.getByRole("button", { name: "Revisar antes de executar" }));
    expect(screen.getByRole("alert")).toHaveTextContent("Falha ao registrar");
    expect(screen.getByLabelText("Mensagem do commit")).toHaveTextContent("corrige compatibilidade");
    expect(on.onDecide).not.toHaveBeenCalled();
    expect(onSuggest).toHaveBeenCalledOnce();
  });

  it("handles a failed suggestion and continues manually with the keyboard", async () => {
    const onSuggest = vi.fn(async () => { throw new Error("Provedor indisponível"); });
    render(<TaskPublishing task={task} actions={[]} busy={false} locked={false} {...handlers()} onSuggest={onSuggest} />);
    await userEvent.click(screen.getByRole("button", { name: "Commit" }));
    await userEvent.click(screen.getByRole("button", { name: "Sugerir mensagem completa" }));
    expect(screen.getByRole("alert")).toHaveTextContent("Provedor indisponível");
    screen.getByRole("button", { name: "Montar passo a passo" }).focus();
    await userEvent.keyboard("{Enter}");
    expect(screen.getByLabelText("Tipo")).toHaveFocus();
  });

  it("offers an optional push only after completed commit and still requires its own review and approval", async () => {
    const on = handlers();
    render(<TaskPublishing task={task} actions={[action({ status: "completed" })]} busy={false} locked={false} {...on} />);
    expect(on.onRequest).not.toHaveBeenCalled();
    expect(on.onDecide).not.toHaveBeenCalled();
    await userEvent.click(screen.getByRole("button", { name: "Revisar push" }));
    expect(on.onRequest).not.toHaveBeenCalled();
    await userEvent.click(screen.getByRole("button", { name: "Revisar antes de executar" }));
    expect(on.onRequest).toHaveBeenCalledWith({ kind: "push" });
    expect(on.onDecide).not.toHaveBeenCalled();
  });

  it.each(["failed", "rejected", "running"] as const)("does not chain a push after %s commit", (status) => {
    render(<TaskPublishing task={task} actions={[action({ status })]} busy={false} locked={false} {...handlers()} />);
    expect(screen.queryByRole("button", { name: "Revisar push" })).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Enviar branch" })).toBeInTheDocument();
  });

  it("allows dismissing the push offer without publishing", async () => {
    const on = handlers();
    render(<TaskPublishing task={task} actions={[action({ status: "completed" })]} busy={false} locked={false} {...on} />);
    await userEvent.click(screen.getByRole("button", { name: "Agora não" }));
    expect(screen.queryByRole("button", { name: "Revisar push" })).not.toBeInTheDocument();
    expect(on.onRequest).not.toHaveBeenCalled();
  });

  it("moves from the same commit draft through pending approval to a successful push offer", async () => {
    const on = handlers();
    const onSuggest = async () => ({ provider: "fake", draft: { type: "fix", scope: "", summary: "corrige teste", details: [] } });
    const props = { task, busy: false, locked: false, ...on, onSuggest };
    const view = render(<TaskPublishing {...props} actions={[]} />);
    await userEvent.click(screen.getByRole("button", { name: "Commit" }));
    await userEvent.click(screen.getByRole("button", { name: "Sugerir mensagem completa" }));
    await userEvent.click(screen.getByRole("button", { name: "Revisar antes de executar" }));
    view.rerender(<TaskPublishing {...props} actions={[action()]} />);
    expect(screen.getByRole("group", { name: "Aprovação: Commit" })).toHaveFocus();
    await userEvent.click(screen.getByRole("button", { name: "Aprovar e executar" }));
    expect(on.onDecide).toHaveBeenCalledWith("action-1", "approve");
    view.rerender(<TaskPublishing {...props} actions={[action({ status: "completed" })]} />);
    expect(screen.queryByRole("form", { name: "Assistente de commit" })).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Revisar push" })).toBeInTheDocument();
    expect(screen.getByRole("group", { name: "Próximo passo após commit" })).toHaveFocus();
    expect(on.onRequest).toHaveBeenCalledOnce();
  });

  it("mostra o que a ação pendente fará e envia a decisão do operador", async () => {
    const on = handlers();
    render(<TaskPublishing task={task} actions={[action(), action({ id: "old", status: "failed", kind: "push", title: null, result: "Falhou: sem remoto" })]} busy={false} locked={false} {...on} />);
    const card = screen.getByRole("group", { name: "Aprovação: Commit" });
    expect(card).toHaveTextContent("Adiciona nota");
    expect(card).toHaveTextContent("2 arquivo(s)");
    expect(card).toHaveTextContent("a.ts, b.ts");
    expect(screen.getByText("Falhou: sem remoto")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Enviar branch" })).not.toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "Rejeitar" }));
    await userEvent.click(screen.getByRole("button", { name: "Aprovar e executar" }));
    expect(on.onDecide.mock.calls).toEqual([["action-1", "reject"], ["action-1", "approve"]]);
  });

  it("bloqueia novas ações enquanto o agente trabalha", () => {
    render(<TaskPublishing task={{ ...task, status: "running" }} actions={[]} busy={false} locked {...handlers()} />);
    expect(screen.getByRole("button", { name: "Commit" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "Remover cópia separada" })).toBeDisabled();
    expect(screen.getByText("Disponível quando o agente terminar a rodada.")).toBeInTheDocument();
  });
});

describe("TaskPublishing com pull request", () => {
  it("mostra o estado do pull request com link e pede atualização sob demanda", async () => {
    const onRefreshPullRequests = vi.fn();
    render(<TaskPublishing task={task} actions={[]} busy={false} locked={false} {...handlers()} onRefreshPullRequests={onRefreshPullRequests}
      pullRequests={[{ taskId: "task-1", directoryId: "d", headBranch: "eleazar/t-task1", number: 12, url: "https://github.com/o/r/pull/12", title: "Adiciona nota", state: "open", isDraft: false,
        reviewDecision: "changes_requested", mergeable: "conflicting", checks: { total: 4, passed: 3, failed: 1, pending: 0, failing: ["e2e"] }, fetchedAt: at }]} />);
    expect(screen.getByRole("link", { name: "#12 Adiciona nota" })).toHaveAttribute("href", "https://github.com/o/r/pull/12");
    expect(screen.getByText("3/4 checks · falhou: e2e")).toBeInTheDocument();
    expect(screen.getByText("alterações solicitadas")).toBeInTheDocument();
    expect(screen.getByText("conflito de merge")).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "Atualizar pull request" }));
    expect(onRefreshPullRequests).toHaveBeenCalledOnce();
  });
});

describe("TaskFollowUp", () => {
  it("envia a mensagem sem espaços nas pontas e limpa o campo", async () => {
    const onSend = vi.fn();
    render(<TaskFollowUp busy={false} resumesSession onSend={onSend} />);
    const field = screen.getByLabelText("Nova mensagem para o agente");
    expect(screen.getByRole("button", { name: "Enviar" })).toBeDisabled();
    await userEvent.type(field, "  Ajuste o teste  ");
    await userEvent.click(screen.getByRole("button", { name: "Enviar" }));
    expect(onSend).toHaveBeenCalledWith("Ajuste o teste");
    expect(field).toHaveValue("");
  });
});
