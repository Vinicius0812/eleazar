import { createRequire } from "node:module";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { HostConditions, type HostInterruption } from "../src/control-room/host-conditions.js";

interface Conditions { watch(): void; serverReady(): void; suspend(): void; resume(): void; stop(): void }
const { createConditions } = createRequire(import.meta.url)("../apps/desktop/conditions.cjs") as {
  createConditions(options: { send(message: unknown): void; online(): boolean; everyMs?: number }): Conditions;
};

describe("condições do host", () => {
  let now: number;
  let elapsed: number;
  let online: boolean;
  let onInterrupted: ReturnType<typeof vi.fn<(kind: HostInterruption, reason: string) => void>>;
  let onSteady: ReturnType<typeof vi.fn<() => void>>;
  let conditions: HostConditions;
  /** One check after both clocks moved. */
  const pass = (clock: number, real = clock) => { now += clock; elapsed += real; conditions.check(); };
  const kinds = () => onInterrupted.mock.calls.map(([kind]) => kind);
  const tell = (event: string) => { conditions.receive({ type: "eleazar:host", event }); };

  beforeEach(() => {
    now = Date.parse("2026-01-10T12:00:00.000Z");
    elapsed = 0;
    online = true;
    onInterrupted = vi.fn<(kind: HostInterruption, reason: string) => void>();
    onSteady = vi.fn<() => void>();
    conditions = new HostConditions({ onInterrupted, onSteady, online: () => online, now: () => now, elapsed: () => elapsed, tickMs: 5_000 });
  });

  it("ignora correções pequenas e percebe o relógio adiantado ou atrasado", () => {
    pass(5_000);
    pass(7_000, 5_000);
    pass(-10_000, 5_000);
    expect(kinds()).toEqual([]);
    pass(3_600_000, 5_000);
    pass(-3_600_000, 5_000);
    expect(kinds()).toEqual(["clock_changed", "clock_changed"]);
  });

  it("percebe uma suspensão que ninguém avisou", () => {
    pass(5_000);
    pass(600_000);
    expect(kinds()).toEqual(["suspended"]);
    expect(conditions.issue()).toBeNull();
  });

  it("interrompe uma vez por suspensão avisada e só libera envios na volta", () => {
    tell("suspend");
    tell("suspend");
    expect(kinds()).toEqual(["suspended"]);
    expect(conditions.issue()).toContain("suspensão");
    pass(3_600_000);
    expect(conditions.issue()).toContain("suspensão");
    tell("resume");
    tell("resume");
    pass(5_000);
    expect(conditions.issue()).toBeNull();
    expect(kinds()).toEqual(["suspended"]);
    expect(onSteady).toHaveBeenCalledOnce();
  });

  it("não fica preso se o aviso de volta se perder", () => {
    tell("suspend");
    pass(3_600_000);
    for (let index = 0; index < 24; index += 1) pass(5_000);
    expect(conditions.issue()).toBeNull();
  });

  it("depois de uma mudança do relógio, espera para aplicar prazos", () => {
    pass(3_600_000, 5_000);
    for (let index = 0; index < 100; index += 1) pass(5_000);
    expect(onSteady).not.toHaveBeenCalled();
    for (let index = 0; index < 40; index += 1) pass(5_000);
    expect(onSteady).toHaveBeenCalled();
  });

  it("a rede só conta como perdida em duas leituras, e a volta libera sem interromper nada", () => {
    online = false;
    pass(5_000);
    expect(conditions.issue()).toBeNull();
    pass(5_000);
    expect(conditions.issue()).toContain("sem conexão");
    online = true;
    pass(5_000);
    expect(conditions.issue()).toBeNull();
    tell("offline");
    expect(conditions.issue()).toContain("sem conexão");
    tell("online");
    expect(conditions.issue()).toBeNull();
    expect(kinds()).toEqual([]);
  });

  it("ignora mensagens desconhecidas", () => {
    for (const message of [null, "suspend", { event: "suspend" }, { type: "eleazar:host" }, { type: "eleazar:host", event: "exit" }]) conditions.receive(message);
    expect(kinds()).toEqual([]);
    expect(conditions.issue()).toBeNull();
  });
});

describe("avisos do aplicativo desktop", () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });

  it("confirma a rede em duas leituras e repete o estado para um servidor novo", () => {
    let online = true;
    const send = vi.fn<(message: unknown) => void>();
    const events = () => send.mock.calls.map(([message]) => (message as { event: string }).event);
    const conditions = createConditions({ send, online: () => online, everyMs: 1_000 });
    conditions.watch();
    vi.advanceTimersByTime(3_000);
    expect(events()).toEqual(["online"]);
    online = false;
    vi.advanceTimersByTime(1_000);
    online = true;
    vi.advanceTimersByTime(3_000);
    expect(events()).toEqual(["online"]);
    online = false;
    vi.advanceTimersByTime(3_000);
    expect(events()).toEqual(["online", "offline"]);

    conditions.suspend();
    conditions.suspend();
    conditions.serverReady();
    conditions.resume();
    conditions.resume();
    expect(events().slice(2)).toEqual(["suspend", "offline", "suspend", "resume"]);
    conditions.stop();
    expect(vi.getTimerCount()).toBe(0);
  });
});
