import { networkInterfaces } from "node:os";
import { performance } from "node:perf_hooks";

export type HostInterruption = "suspended" | "clock_changed";

export interface HostConditionsOptions {
  /** Whatever is in progress must stop, and nothing resumes by itself afterwards. */
  onInterrupted(kind: HostInterruption, reason: string): void;
  /** The computer came back or some time passed, and the clock was not changed recently. */
  onSteady?: () => void;
  /** Whether some network is connected. It never proves that the providers answer. */
  online?: () => boolean;
  /** Clock of the computer, in milliseconds. It may be changed at any time. */
  now?: () => number;
  /** Milliseconds that only grow, whatever happens to the clock. */
  elapsed?: () => number;
  tickMs?: number;
}

/** Smaller corrections, such as those of the time service, change nothing. */
export const clockJumpMs = 30_000;
/** How long the host has to be without running, beyond the interval between two checks. */
export const suspensionGapMs = 30_000;
/** After a change of the clock, deadlines are not applied to idle goals for this long: the new time may be wrong. */
const settleMs = 10 * 60_000;
/** A host that keeps running this long is awake, even if nobody told it. */
const awakeMs = 2 * 60_000;
const steadyMs = 60_000;

const reasons: Readonly<Record<HostInterruption, string>> = {
  suspended: "O computador foi suspenso ou hibernou. Nada será reenviado sem um novo início.",
  clock_changed: "O relógio do computador mudou durante a execução. Confira a data e a hora; nada será reenviado sem um novo início."
};

/**
 * Watches what invalidates the work of this host: suspension, changes of the clock and a lost connection. The desktop app
 * reports what Windows tells it; without it, the comparison of the two clocks finds the same interruptions a little later.
 */
export class HostConditions {
  #timer: ReturnType<typeof setInterval> | undefined;
  #last: { now: number; elapsed: number };
  #suspendedAt: number | null = null;
  /** Null until the desktop app reports it. */
  #reported: boolean | null = null;
  /** Consecutive readings without any network. */
  #misses = 0;
  #clockChangedAt = -Infinity;
  #steadyAt: number;

  constructor(private readonly options: HostConditionsOptions) {
    this.#last = this.#read();
    this.#steadyAt = this.#last.elapsed;
  }

  start(): void {
    this.#last = this.#read();
    this.#timer ??= setInterval(() => { this.check(); }, this.#tickMs);
    this.#timer.unref();
  }
  close(): void {
    clearInterval(this.#timer);
    this.#timer = undefined;
  }

  /** Message of the desktop app. Anything else is ignored. */
  receive(message: unknown): void {
    if (typeof message !== "object" || message === null || !("type" in message) || message.type !== "eleazar:host" || !("event" in message)) return;
    switch (message.event) {
      case "suspend": this.suspend(); break;
      case "resume": this.resume(); break;
      case "online": this.#reported = true; break;
      case "offline": this.#reported = false; break;
      default: break;
    }
  }

  suspend(): void {
    if (this.#suspendedAt !== null) return;
    this.#suspendedAt = this.#read().elapsed;
    this.options.onInterrupted("suspended", reasons.suspended);
  }

  /** Harmless to repeat. It only allows new requests: nothing that stopped goes on. */
  resume(): void {
    if (this.#suspendedAt === null) return;
    this.#suspendedAt = null;
    // The time asleep was already accounted for by the suspension.
    this.#last = this.#read();
    this.#steady();
  }

  /** Why nothing may be sent now. Null when nothing prevents it. */
  issue(): string | null {
    if (this.#suspendedAt !== null) return "O computador está em suspensão. Nada foi enviado.";
    if (this.#reported === false || this.#misses >= 2) return "O computador está sem conexão de rede. Nada foi enviado; retome quando ela voltar.";
    return null;
  }

  check(): void {
    const last = this.#last;
    const current = this.#last = this.#read();
    this.#misses = this.#online() ? 0 : this.#misses + 1;
    const clock = current.now - last.now;
    const elapsed = current.elapsed - last.elapsed;
    const gap = Math.max(clock, elapsed) >= this.#tickMs + suspensionGapMs;
    if (this.#suspendedAt !== null) {
      // The notice of the return may get lost. Time asleep does not count as being awake.
      if (gap) this.#suspendedAt = current.elapsed;
      else if (current.elapsed - this.#suspendedAt >= awakeMs) this.resume();
      return;
    }
    if (Math.abs(clock - elapsed) >= clockJumpMs) {
      this.#clockChangedAt = current.elapsed;
      this.options.onInterrupted("clock_changed", reasons.clock_changed);
    } else if (gap) this.options.onInterrupted("suspended", reasons.suspended);
    else if (current.elapsed - this.#steadyAt >= steadyMs) this.#steady();
  }

  #steady(): void {
    const { elapsed } = this.#last;
    if (elapsed - this.#clockChangedAt < settleMs) return;
    this.#steadyAt = elapsed;
    this.options.onSteady?.();
  }

  get #tickMs(): number { return this.options.tickMs ?? 5_000; }
  #read(): { now: number; elapsed: number } {
    return { now: this.options.now?.() ?? Date.now(), elapsed: this.options.elapsed?.() ?? performance.now() };
  }
  /** A reading that fails says nothing, so it does not count as a lost connection. */
  #online(): boolean {
    try { return (this.options.online ?? hasNetwork)(); } catch { return true; }
  }
}

function hasNetwork(): boolean {
  return Object.values(networkInterfaces()).some((addresses) => addresses?.some(({ internal }) => !internal) === true);
}
