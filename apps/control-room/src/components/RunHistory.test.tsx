import { cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";

import type { ControlRoomClient, ExecutionHistoryPage, Run } from "../services/contracts.js";
import { historyPageSize, RunHistory } from "./RunHistory.js";

afterEach(cleanup);

const run = (index: number, status: Run["status"] = "completed"): Run => ({ id: `run-${index}`, taskId: "t", provider: "codex", status, startedAt: "2026-01-01T10:00:00.000Z", finishedAt: null, summary: null });
const item = (index: number) => ({ execution: run(index), taskTitle: `Tarefa ${index}`, projectId: "p", lastLog: null }) as ExecutionHistoryPage["items"][number];
/** Newest first, like the host: `before` is the number of the last run already read. */
const pages = (total: () => number) => vi.fn(async ({ before, limit = historyPageSize }: { before?: number; limit?: number }): Promise<ExecutionHistoryPage> => {
  const from = (before ?? total() + 1) - 1;
  const items = Array.from({ length: Math.min(limit, from) }, (_, index) => item(from - index));
  const last = from - items.length + 1;
  return { items, nextCursor: last > 1 ? last : null };
});
const view = (client: Partial<ControlRoomClient>, runs: Run[]) =>
  <RunHistory client={client as ControlRoomClient} runs={runs} tasks={[]} projectName={() => "Projeto"} latestLog={() => undefined} onOpen={() => undefined} />;
/** Looks only in the footer: a role query over the whole screen also computes the name of every run's button. */
const more = () => {
  const footer = document.querySelector<HTMLElement>(".panel-footer");
  if (!footer) throw new Error("The history footer is not on screen.");
  return within(footer).queryByRole("button", { name: "Carregar mais" });
};

describe("RunHistory", () => {
  it("carrega as páginas seguintes até o fim, com o estado atual do snapshot", async () => {
    const listExecutionHistory = pages(() => 120);
    render(view({ listExecutionHistory }, [run(120, "running")]));
    expect(await screen.findByText("50 rodadas exibidas")).toBeInTheDocument();
    expect(screen.getByText("Tarefa 120").closest("article")!.querySelector(".status")).toHaveClass("running");
    await userEvent.click(more()!);
    expect(await screen.findByText("100 rodadas exibidas")).toBeInTheDocument();
    expect(listExecutionHistory).toHaveBeenLastCalledWith({ limit: 50, before: 71 });
    await userEvent.click(more()!);
    expect(await screen.findByText("120 rodadas exibidas")).toBeInTheDocument();
    expect(more()).toBeNull();
  });

  it("relê o que está na tela quando surge uma rodada, sem lacuna nem repetição", async () => {
    let total = 120;
    const listExecutionHistory = pages(() => total);
    const client = { listExecutionHistory };
    const screenView = render(view(client, [run(120)]));
    await screen.findByText("50 rodadas exibidas");
    await userEvent.click(more()!);
    await screen.findByText("100 rodadas exibidas");
    total = 121;
    screenView.rerender(view(client, [run(121), run(120)]));
    expect(await screen.findByText("Tarefa 121")).toBeInTheDocument();
    const titles = screen.getAllByRole("heading", { level: 3 }).map((heading) => heading.textContent);
    expect(titles).toEqual(Array.from({ length: 100 }, (_, index) => `Tarefa ${121 - index}`));
  });

  it("usa as rodadas do snapshot com um host sem a rota paginada", async () => {
    const listExecutionHistory = vi.fn().mockRejectedValue(Object.assign(new Error("Rota nao encontrada."), { status: 404 }));
    render(view({ listExecutionHistory }, Array.from({ length: 60 }, (_, index) => run(index + 1))));
    await waitFor(() => expect(more()).toBeInTheDocument());
    expect(screen.getByText("50 rodadas exibidas")).toBeInTheDocument();
    await userEvent.click(more()!);
    expect(screen.getByText("60 rodadas exibidas")).toBeInTheDocument();
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("mostra a falha e permite tentar de novo", async () => {
    const listExecutionHistory = pages(() => 1);
    listExecutionHistory.mockRejectedValueOnce(new Error("rede caiu"));
    render(view({ listExecutionHistory }, []));
    expect(await screen.findByRole("alert")).toHaveTextContent("rede caiu");
    await userEvent.click(screen.getByRole("button", { name: "Tentar novamente" }));
    expect(await screen.findByText("1 rodada exibida")).toBeInTheDocument();
    expect(screen.queryByRole("alert")).toBeNull();
  });
});
