import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, expect, it, vi } from "vitest";

import { OrchestrationPage, orchestrationHash, orchestrationRoute } from "./OrchestrationPage.js";
import { formatDuration } from "./UsageHistory.js";
import { chooseOption } from "../test-utils/chooseOption.js";
import type { ControlRoomClient, Project, UsageHistory, UsageHistoryFilter, UsageItem } from "../services/contracts.js";

const at = "2026-12-26T12:00:00.000Z";
const project: Project = { id: "p1", name: "Eleazar", path: "C:/dev/eleazar", isolation: "worktree", createdAt: at, directories: [] };
const item = (id: string, extra: Partial<UsageItem>): UsageItem => ({ id, role: "task", state: "completed", at, startedAt: at, finishedAt: at, durationMs: 65_000, provider: "claude", model: "haiku",
  projectId: "p1", areaId: null, areaName: null, title: `Item ${id}`, usage: null, coverage: "unavailable", source: { kind: "execution", executionId: id }, ...extra });
const items = [
  item("e1", { usage: { total: 0 }, coverage: "reported" }),
  item("e2", { state: "failed", model: null }),
  item("k1", { role: "planning", title: null, usage: { total: 1_500, input: 1_000 }, coverage: "reported", source: { kind: "coordination", conversationId: "c1", coordinationId: "k1" } })
];
const history = vi.fn(async ({ period = "7d", group = "all" }: UsageHistoryFilter): Promise<UsageHistory> => {
  const listed = group === "failed" ? [items[1]!] : items;
  return { period, group, since: at, readAt: at, options: { providers: ["claude", "codex"], models: ["haiku", "~"] }, items: listed, count: listed.length,
    totals: { executions: 3, completed: 2, failed: 1, cancelled: 0, interrupted: 0, active: 0, reported: 2, unavailable: 1, notStarted: 0, duration: { ms: 195_000, measured: 3 },
      tokens: [{ field: "total", total: 1_500, reported: 2 }, { field: "input", total: 1_000, reported: 1 }, { field: "output", total: null, reported: 0 },
        { field: "thinking", total: null, reported: 0 }, { field: "cacheRead", total: null, reported: 0 }] } };
});
const client = { getUsageHistory: history, listProjectAreas: vi.fn(async () => []) } as unknown as ControlRoomClient;
const page = (location: ReturnType<typeof orchestrationRoute>, api = client) => <OrchestrationPage client={api} projects={[project]} revision={0} location={location} />;

beforeEach(() => { history.mockClear(); });

it("shows the last 7 days with coverage, reported zeros and unavailable fields", async () => {
  render(page({ projectId: "", areaId: "", view: "usage" }));
  expect(await screen.findByText("Cobertura: 2 de 3 execuções (66%)")).toBeInTheDocument();
  expect(history).toHaveBeenCalledExactlyOnceWith({ period: "7d", group: "all", limit: 50 });
  expect(screen.getByRole("button", { name: /Tokens no total/ })).toHaveTextContent(`${(1_500).toLocaleString("pt-BR")}Tokens no totalInformado por 2 de 3 execuções`);
  expect(screen.getByRole("button", { name: /Tokens de saída/ })).toHaveTextContent("Indisponível");
  const details = screen.getByRole("region", { name: "Detalhes: execuções" });
  const [first, second, third] = within(details).getAllByRole("listitem");
  expect(first).toHaveTextContent("0 tokens no total");
  expect(first).toHaveTextContent("Duração: 1 min 5 s");
  expect(within(first!).getByRole("link")).toHaveAttribute("href", "#/executions/e1");
  expect(second).toHaveTextContent("Consumo indisponível: o provedor não informou.");
  expect(second).toHaveTextContent("modelo não informado");
  expect(within(third!).getByRole("link", { name: /Abrir na conversa: Planejamento/ })).toHaveAttribute("href", "#/chat/c1?coordination=k1");
});

it("opens the executions of a total and combines the filters", async () => {
  const user = userEvent.setup();
  render(page({ projectId: "p1", areaId: "a1", view: "usage" }));
  await user.click(await screen.findByRole("button", { name: /Com falha/ }));
  expect(screen.getByRole("button", { name: /Com falha/ })).toHaveAttribute("aria-pressed", "true");
  await waitFor(() => expect(within(screen.getByRole("region", { name: "Detalhes: com falha" })).getAllByRole("listitem")).toHaveLength(1));
  await chooseOption(user, "Período do histórico", "Últimos 30 dias");
  await chooseOption(user, "Provedor do histórico", "Claude");
  await screen.findByRole("region", { name: "Detalhes: com falha" });
  await chooseOption(user, "Modelo do histórico", "Modelo não informado");
  await waitFor(() => expect(history).toHaveBeenLastCalledWith({ period: "30d", group: "failed", limit: 50, projectId: "p1", areaId: "a1", provider: "claude", model: "~" }));
});

it("never shows numbers of another scope and explains an outdated host", async () => {
  const view = render(page({ projectId: "", areaId: "", view: "usage" }));
  await screen.findByText(/Cobertura/);
  history.mockRejectedValueOnce(new Error("Rota nao encontrada."));
  view.rerender(page({ projectId: "p1", areaId: "", view: "usage" }));
  expect(screen.queryByText(/Cobertura/)).toBeNull();
  expect(await screen.findByRole("alert")).toHaveTextContent("Reinicie o Control Room");
});

it("says that the unified reading includes the chat and shows entries without project, date or page", async () => {
  const base = await history({});
  const { container } = render(page({ projectId: "", areaId: "", view: "usage" }));
  await screen.findByText(/Cobertura/);
  expect(screen.queryByText("Consumo unificado.")).toBeNull();
  expect(container).not.toHaveTextContent("gravados no cache");

  const unified = vi.fn(async (): Promise<UsageHistory> => ({ ...base, reading: "unified", count: 2, totals: { ...base.totals, tokens: [...base.totals.tokens, { field: "cacheWrite", total: 4, reported: 1 }] },
    items: [item("m1", { role: "chat", title: null, usage: { total: 3, cacheWrite: 4 }, coverage: "reported", source: { kind: "conversation", conversationId: "c1" } }),
      item("c1", { role: "cli", title: null, projectId: null, at: "", startedAt: null, finishedAt: null, durationMs: null, source: { kind: "none" } })] }));
  const view = render(page({ projectId: "", areaId: "", view: "usage" }, { ...client, getUsageHistory: unified } as unknown as ControlRoomClient));
  const shown = within(view.container);
  expect(await shown.findByRole("note")).toHaveTextContent("Os totais agora incluem chat, chat em grupo, sugestões e comandos do terminal");
  expect(shown.getByRole("button", { name: /Tokens gravados no cache/ })).toHaveTextContent("4");
  const [chat, cli] = within(shown.getByRole("region", { name: "Detalhes: execuções" })).getAllByRole("listitem");
  expect(chat).toHaveTextContent("3 tokens no total, 4 tokens gravados no cache");
  expect(within(chat!).getByRole("link", { name: /Abrir na conversa: Chat/ })).toHaveAttribute("href", "#/chat/c1");
  expect(cli).toHaveTextContent("Sem projeto · Registro em data não informada");
  expect(within(cli!).queryByRole("link")).toBeNull();
});

it("keeps the view in the address and formats durations", () => {
  expect(orchestrationRoute(orchestrationHash("p1", "a1", "usage"))).toEqual({ projectId: "p1", areaId: "a1", view: "usage" });
  expect(orchestrationHash("p1")).toBe("#/orchestration?project=p1");
  expect([450, 60_000, 3_725_000].map(formatDuration)).toEqual(["450 ms", "1 min", "1 h 2 min"]);
});
