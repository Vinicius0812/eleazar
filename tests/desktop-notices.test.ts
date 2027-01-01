import { createRequire } from "node:module";

import { afterEach, beforeEach, expect, it, vi } from "vitest";

// Notices, clock and local API are simulated: nothing here reaches Electron, Windows or a provider.
type Event = { kind: string; id: string; hash?: string };
interface Notices { sync(): void; stop(): void; suspend(): void; resume(): void; server(kind: string): void }
const { countsLabel, createNotices, createObserver, group } = createRequire(import.meta.url)("../apps/desktop/notices.cjs") as {
  countsLabel(snapshot: unknown): string;
  createNotices(options: Record<string, unknown>): Notices;
  createObserver(): { work(snapshot: unknown, automations: unknown): Event[]; usage(providers: unknown): Event[]; goals(list: unknown): Event[] };
  group(events: Event[]): Array<{ tag: string; title: string; body: string; hash: string }>;
};

const secret = "Segredo do cliente";
const task = (id: string, status: string, over: object = {}) => ({ id, status, title: secret, prompt: secret, ...over });
const snapshot = (tasks: object[], over: object = {}) => ({ tasks, executions: [], actions: [], pullRequests: [], ...over });
const automation = (status: string, lastRun: object | null = null) => ({ id: "auto", name: secret, status, lastRun });
const run = (id: string, status: string, over: object = {}) => ({ id, status, trigger: "schedule", taskId: `task-${id}`, reasonCode: null, ...over });
const kinds = (events: Event[]) => events.map(({ kind }) => kind);

beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => { vi.useRealTimers(); });

it("announces what changed once, never the starting point or a failed reading", () => {
  const observer = createObserver();
  const before = snapshot([task("a", "running"), task("b", "running"), task("c", "failed"), task("d", "completed")]);
  const after = snapshot([task("a", "completed"), task("b", "waiting_approval"), task("c", "failed"), task("d", "completed")],
    { actions: [{ id: "x", taskId: "d", status: "pending" }] });
  expect(observer.work(before, [])).toEqual([]);
  expect(observer.work(null, [])).toEqual([]);
  expect(observer.work(after, null)).toEqual([]);
  expect(observer.work(after, [])).toEqual([{ kind: "completed", id: "a", hash: "#/tasks/a" }, { kind: "decision", id: "b", hash: "#/tasks/b" },
    { kind: "decision", id: "d", hash: "#/tasks/d/publish" }]);
  expect(observer.work(after, [])).toEqual([]);
  expect(kinds(observer.work(snapshot([task("a", "completed"), task("b", "failed")], { pullRequests: [{ taskId: "a", state: "open", checks: { failed: 1 } }] }), [])))
    .toEqual(["pullRequest", "failed"]);
});

it("tells an automation once, without repeating its task", () => {
  const observer = createObserver();
  observer.work(snapshot([]), [automation("active")]);
  expect(kinds(observer.work(snapshot([task("task-1", "running")]), [automation("active", run("1", "running"))]))).toEqual(["automationStarted"]);
  expect(observer.work(snapshot([task("task-1", "completed")]), [automation("active", run("1", "running"))])).toEqual([]);
  expect(kinds(observer.work(snapshot([task("task-1", "completed")]), [automation("active", run("1", "completed"))]))).toEqual(["automationCompleted"]);

  observer.work(snapshot([task("task-2", "running")]), [automation("active", run("2", "running"))]);
  expect(kinds(observer.work(snapshot([task("task-2", "failed")]), [automation("paused", run("2", "failed"))]))).toEqual(["automationPaused"]);
});

it("still tells the end of a run replaced by a newer one, and repeated refusals only once", () => {
  const observer = createObserver();
  const skipped = (id: string) => automation("active", run(id, "skipped", { taskId: null, reasonCode: "overlap" }));
  observer.work(snapshot([task("task-1", "running")]), [automation("active", run("1", "running"))]);
  expect(kinds(observer.work(snapshot([task("task-1", "running")]), [skipped("2")]))).toEqual(["automationStopped"]);
  expect(observer.work(snapshot([task("task-1", "running")]), [skipped("3")])).toEqual([]);
  expect(kinds(observer.work(snapshot([task("task-1", "completed")]), [skipped("3")]))).toEqual(["automationCompleted"]);
  expect(observer.work(snapshot([task("task-1", "completed")]), [skipped("3")])).toEqual([]);
});

it("reports usage and unavailability when they get worse, only for enabled providers", () => {
  const observer = createObserver();
  const provider = (state: string, over: object = {}) => ({ provider: "codex", available: true, authenticated: true, preferences: { enabled: true }, usage: { quota: { state } }, ...over });
  expect(observer.usage([provider("ok")])).toEqual([]);
  expect(kinds(observer.usage([provider("low")]))).toEqual(["quotaLow"]);
  expect(observer.usage(null)).toEqual([]);
  expect(observer.usage([provider("low")])).toEqual([]);
  expect(kinds(observer.usage([provider("exhausted", { authenticated: false })]))).toEqual(["providerDown", "quotaExhausted"]);
  expect(observer.usage([provider("ok", { available: false, preferences: { enabled: false } })])).toEqual([]);
});

it("groups events of the same kind, without any text of the operator", () => {
  const observer = createObserver();
  observer.work(snapshot([task("a", "running"), task("b", "running")]), []);
  const notices = group(observer.work(snapshot([task("a", "completed"), task("b", "completed")]), []));
  expect(notices).toEqual([{ tag: "completed", title: "2 tarefas concluídas", body: "Abra o Eleazar para ver os detalhes.", hash: "#/tasks" }]);
  expect(JSON.stringify(notices)).not.toContain(secret);
});

it("counts tasks for the tray", () => {
  expect(countsLabel(null)).toBe("");
  expect(countsLabel(snapshot([]))).toBe("Tarefas: nenhuma em andamento ou pendente");
  expect(countsLabel(snapshot([task("a", "running"), task("b", "planning", { waitingForSlot: true }), task("c", "waiting_approval"), task("d", "failed")])))
    .toBe("Tarefas: 1 em andamento · 1 na fila · 1 aguardando você · 1 com erro");
});

it("announces a goal once for each reason, without its title", () => {
  const { goals } = createObserver();
  const waiting = { goalId: "g1", title: secret, key: "g1:approval:1" };
  expect(goals([])).toEqual([]);
  const events = goals([waiting]);
  expect(events).toEqual([{ kind: "goal", id: "g1", hash: "#/goals/g1" }]);
  expect(JSON.stringify(group(events))).not.toContain(secret);
  expect(goals(null)).toEqual([]);
  expect(goals([waiting])).toEqual([]);
  expect(kinds(goals([{ ...waiting, key: "g1:delivery:2" }]))).toEqual(["goal"]);
});

function setup() {
  const facts = { enabled: true, focused: false, tasks: [task("a", "running")] };
  const read = vi.fn(async (path: string) => path === "snapshot" ? snapshot(facts.tasks) : []);
  const made: Array<{ title: string; body: string; click(): void; close: ReturnType<typeof vi.fn> }> = [];
  const create = vi.fn((options: { title: string; body: string }) => {
    const listeners: Record<string, () => void> = {};
    const notice = { ...options, on: (name: string, listener: () => void) => { listeners[name] = listener; }, show: vi.fn(), close: vi.fn(), click: () => listeners.click!() };
    made.push(notice);
    return notice;
  });
  const open = vi.fn();
  const notices = createNotices({ enabled: () => facts.enabled, supported: () => true, read, create, focused: () => facts.focused, open, everyMs: 1_000, providersMs: 10_000, maxShown: 2 });
  return { facts, read, made, open, notices };
}

it("reads nothing while off, and opens the right screen on a click", async () => {
  const { facts, read, made, open, notices } = setup();
  facts.enabled = false;
  notices.sync();
  notices.server("serverDown");
  await vi.advanceTimersByTimeAsync(5_000);
  expect(read).not.toHaveBeenCalled();
  expect(made).toEqual([]);

  facts.enabled = true;
  notices.sync();
  await vi.advanceTimersByTimeAsync(0);
  facts.tasks = [task("a", "completed")];
  await vi.advanceTimersByTimeAsync(3_000);
  expect(made).toHaveLength(1);
  expect(read.mock.calls.filter(([path]) => path === "providers/status")).toHaveLength(1);
  made[0]!.click();
  expect(open).toHaveBeenCalledWith("#/tasks/a");

  facts.enabled = false;
  notices.sync();
  const reads = read.mock.calls.length;
  await vi.advanceTimersByTimeAsync(5_000);
  expect(read).toHaveBeenCalledTimes(reads);
});

it("stays quiet while the window is in use and while suspended, and keeps few notices", async () => {
  const { facts, read, made, notices } = setup();
  notices.sync();
  await vi.advanceTimersByTimeAsync(0);
  facts.focused = true;
  facts.tasks = [task("a", "completed")];
  await vi.advanceTimersByTimeAsync(1_000);
  facts.focused = false;
  await vi.advanceTimersByTimeAsync(1_000);
  expect(made).toEqual([]);

  notices.suspend();
  const reads = read.mock.calls.length;
  await vi.advanceTimersByTimeAsync(5_000);
  expect(read).toHaveBeenCalledTimes(reads);
  notices.resume();
  notices.resume();
  for (const id of ["b", "c", "d"]) {
    facts.tasks = [...facts.tasks, task(id, "failed")];
    await vi.advanceTimersByTimeAsync(1_000);
  }
  expect(made).toHaveLength(3);
  expect(made[0]!.close).toHaveBeenCalledOnce();
  notices.stop();
  expect(made[2]!.close).toHaveBeenCalledOnce();
  expect(vi.getTimerCount()).toBe(0);
});
