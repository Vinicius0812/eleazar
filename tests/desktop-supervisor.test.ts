import { createRequire } from "node:module";

import { afterEach, beforeEach, expect, it, vi } from "vitest";

// The server is simulated: no process is started or ended here.
interface Supervisor { state(): string; restarts(): number; watch(): void; exited(requested?: boolean): void; retry(): void; suspend(): void; resume(): void; stop(): void }
const { createSupervisor, describeResources } = createRequire(import.meta.url)("../apps/desktop/supervisor.cjs") as {
  createSupervisor(options: Record<string, unknown>): Supervisor;
  describeResources(facts: Record<string, unknown>): string;
};

beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => { vi.useRealTimers(); });

function setup() {
  const start = vi.fn(async (): Promise<void> => undefined);
  const probe = vi.fn(async () => true);
  const onState = vi.fn();
  const supervisor = createSupervisor({ start, probe, onState, delays: [100, 500], windowMs: 60_000, everyMs: 1_000, maxMisses: 2 });
  supervisor.watch();
  return { supervisor, start, probe, onState };
}

it("starts one new server after a delay, and tells it once", async () => {
  const { supervisor, start, onState } = setup();
  supervisor.exited();
  expect(supervisor.state()).toBe("recovering");
  await vi.advanceTimersByTimeAsync(99);
  expect(start).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(5_000);
  expect(start).toHaveBeenCalledOnce();
  expect(supervisor.restarts()).toBe(1);
  expect(onState.mock.calls).toEqual([["recovering", { restarted: false }], ["ok", { restarted: true }]]);
});

it("gives up after the limit, and tries again only when asked", async () => {
  const { supervisor, start } = setup();
  start.mockRejectedValue(new Error("porta ocupada"));
  supervisor.exited();
  await vi.advanceTimersByTimeAsync(30_000);
  expect(start).toHaveBeenCalledTimes(2);
  expect(supervisor.state()).toBe("down");
  start.mockResolvedValue(undefined);
  supervisor.retry();
  supervisor.retry();
  await vi.advanceTimersByTimeAsync(0);
  expect(start).toHaveBeenCalledTimes(3);
  expect(supervisor.state()).toBe("ok");
});

it("counts repeated exits in the same window, but not a requested restart or old failures", async () => {
  const { supervisor, start } = setup();
  for (let i = 0; i < 5; i++) { supervisor.exited(true); await vi.advanceTimersByTimeAsync(0); }
  expect(start).toHaveBeenCalledTimes(5);
  expect(supervisor.restarts()).toBe(0);
  for (let i = 0; i < 2; i++) { supervisor.exited(); await vi.advanceTimersByTimeAsync(500); }
  await vi.advanceTimersByTimeAsync(60_000);
  supervisor.exited();
  await vi.advanceTimersByTimeAsync(500);
  expect(supervisor.state()).toBe("ok");
  for (let i = 0; i < 2; i++) { supervisor.exited(); await vi.advanceTimersByTimeAsync(500); }
  expect(supervisor.state()).toBe("down");
});

it("reports a server that does not answer, without starting another beside it", async () => {
  const { supervisor, start, probe } = setup();
  probe.mockResolvedValue(false);
  await vi.advanceTimersByTimeAsync(1_000);
  expect(supervisor.state()).toBe("ok");
  await vi.advanceTimersByTimeAsync(5_000);
  expect(supervisor.state()).toBe("slow");
  probe.mockResolvedValue(true);
  await vi.advanceTimersByTimeAsync(1_000);
  expect(supervisor.state()).toBe("ok");
  expect(start).not.toHaveBeenCalled();
});

it("waits through a suspension and leaves nothing behind when stopped", async () => {
  const { supervisor, start, probe } = setup();
  supervisor.suspend();
  await vi.advanceTimersByTimeAsync(10_000);
  expect(probe).not.toHaveBeenCalled();
  supervisor.resume();
  supervisor.resume();
  await vi.advanceTimersByTimeAsync(1_000);
  expect(probe).toHaveBeenCalledOnce();

  supervisor.exited();
  supervisor.suspend();
  await vi.advanceTimersByTimeAsync(10_000);
  expect(start).not.toHaveBeenCalled();
  supervisor.resume();
  await vi.advanceTimersByTimeAsync(100);
  expect(start).toHaveBeenCalledOnce();

  supervisor.exited();
  supervisor.stop();
  await vi.advanceTimersByTimeAsync(10_000);
  expect(start).toHaveBeenCalledOnce();
  expect(vi.getTimerCount()).toBe(0);
});

it("describes resources with counts and sizes only", () => {
  expect(describeResources({ state: "ok", restarts: 1, processes: 4, appBytes: 300 * 1_048_576, serverBytes: null }))
    .toBe("Servidor local respondendo · reinícios automáticos: 1 · memória aproximada: aplicativo 300 MB em 4 processos, servidor não informada");
});
