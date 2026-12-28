import { afterEach, beforeEach, expect, it, vi } from "vitest";

import { HostMaintenance, idleCheckMs, scheduleAutomaticBackup } from "../src/control-room/host-maintenance.js";

const hour = 3_600_000;
let busy: string[];
let stop: () => void;
const backup = vi.fn(async () => ({ path: "backup", createdAt: "2026-12-28", attachments: 0 }));
const report = vi.fn();

beforeEach(() => {
  vi.useFakeTimers();
  backup.mockClear();
  report.mockClear();
  busy = [];
  stop = scheduleAutomaticBackup(new HostMaintenance({ busy: () => busy, backup }), hour, report);
});
afterEach(() => { stop(); vi.useRealTimers(); });

it("copies once per interval while the host is idle", async () => {
  await vi.advanceTimersByTimeAsync(hour - 1);
  expect(backup).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(1);
  expect(backup).toHaveBeenCalledTimes(1);
  await vi.advanceTimersByTimeAsync(hour);
  expect(backup).toHaveBeenCalledTimes(2);
});

it("defers a due copy until the host is idle, without piling up the missed ones", async () => {
  busy = ["tarefas em execução ou preparação"];
  await vi.advanceTimersByTimeAsync(3 * hour);
  expect(backup).not.toHaveBeenCalled();
  busy = [];
  await vi.advanceTimersByTimeAsync(idleCheckMs);
  expect(backup).toHaveBeenCalledTimes(1);
  await vi.advanceTimersByTimeAsync(hour - idleCheckMs);
  expect(backup).toHaveBeenCalledTimes(1);
  await vi.advanceTimersByTimeAsync(idleCheckMs);
  expect(backup).toHaveBeenCalledTimes(2);
  expect(report).not.toHaveBeenCalled();
});

it("reports a failure and waits for the next interval", async () => {
  backup.mockRejectedValueOnce(new Error("disco cheio"));
  await vi.advanceTimersByTimeAsync(hour);
  expect(report).toHaveBeenCalledWith(expect.objectContaining({ message: "disco cheio" }));
  await vi.advanceTimersByTimeAsync(hour - 1);
  expect(backup).toHaveBeenCalledTimes(1);
  await vi.advanceTimersByTimeAsync(1);
  expect(backup).toHaveBeenCalledTimes(2);
});

it("does nothing after it is stopped", async () => {
  busy = ["terminais abertos"];
  await vi.advanceTimersByTimeAsync(hour);
  stop();
  busy = [];
  await vi.advanceTimersByTimeAsync(2 * hour);
  expect(backup).not.toHaveBeenCalled();
});
