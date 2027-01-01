import type { ProviderName } from "./contracts.js";
import { defaultProviderExecutionLimit, type ExecutionLimits } from "./control-room.js";

export function providerLimit(limits: ExecutionLimits, provider: ProviderName): number {
  return Object.hasOwn(limits.providers, provider) ? limits.providers[provider]! : defaultProviderExecutionLimit;
}

export interface SlotOptions {
  signal?: AbortSignal | undefined;
  /** Longest wait. Past it the call is refused, and nothing was started. */
  timeoutMs?: number | undefined;
  /** `true` when the turn starts to wait and `false` when the wait ends, whatever the reason. Never called without a wait. */
  onWait?: ((waiting: boolean) => void) | undefined;
}
interface Waiter { provider: ProviderName; grant(): void }

/** Limits can be raised in the settings while turns wait, and that announces nothing here. */
const recheckMs = 1_000;

/**
 * The turns of agents in progress in this host, whoever asked for them. A slot is taken right before the agent starts
 * and given back after its process ended. Whoever holds one never asks for another nor waits for a queue of the host,
 * so the wait cannot be circular. Without `configure`, as in the CLI, nothing is limited.
 */
export class AgentSlots {
  #limits: (() => ExecutionLimits) | null = null;
  readonly #held = new Map<ProviderName, number>();
  /** In order of arrival. One whose provider is full is passed over and keeps its place. */
  readonly #waiting = new Set<Waiter>();
  #recheck: ReturnType<typeof setInterval> | undefined;

  configure(limits: (() => ExecutionLimits) | null): void {
    this.#limits = limits;
    this.#drain();
  }

  usage(): { total: number; waiting: number; providers: Record<string, number> } {
    return { total: this.#total(), waiting: this.#waiting.size, providers: Object.fromEntries(this.#held) };
  }

  /** Resolves with the release, which is harmless to repeat. */
  async acquire(provider: ProviderName, { signal, timeoutMs, onWait }: SlotOptions = {}): Promise<() => void> {
    if (!this.#limits) return () => {};
    if (signal?.aborted) throw new Error("Execução cancelada antes de iniciar o agente.");
    // Those already waiting could not be admitted, so a free slot is not taken from any of them.
    if (this.#admits(provider, this.#limits())) return this.#take(provider);
    let timer: ReturnType<typeof setTimeout> | undefined;
    let abort: (() => void) | undefined;
    let waiter: Waiter | undefined;
    try {
      return await new Promise<() => void>((resolve, reject) => {
        waiter = { provider, grant: () => resolve(this.#take(provider)) };
        this.#waiting.add(waiter);
        this.#watch();
        abort = () => { this.#leave(waiter!); reject(new Error("Execução cancelada enquanto aguardava uma vaga.")); };
        signal?.addEventListener("abort", abort, { once: true });
        if (timeoutMs !== undefined) {
          timer = setTimeout(() => { this.#leave(waiter!); reject(new Error("O tempo do turno terminou enquanto ele aguardava uma vaga.")); }, Math.min(timeoutMs, 2_147_483_647));
        }
        onWait?.(true);
      });
    } finally {
      clearTimeout(timer);
      if (abort) signal?.removeEventListener("abort", abort);
      if (waiter) this.#leave(waiter);
      onWait?.(false);
    }
  }

  #total(): number { return [...this.#held.values()].reduce((sum, count) => sum + count, 0); }

  #admits(provider: ProviderName, limits: ExecutionLimits): boolean {
    return this.#total() < limits.global && (this.#held.get(provider) ?? 0) < providerLimit(limits, provider);
  }

  #take(provider: ProviderName): () => void {
    this.#held.set(provider, (this.#held.get(provider) ?? 0) + 1);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      const count = this.#held.get(provider)!;
      if (count === 1) this.#held.delete(provider);
      else this.#held.set(provider, count - 1);
      this.#drain();
    };
  }

  #leave(waiter: Waiter): void {
    this.#waiting.delete(waiter);
    this.#watch();
  }

  /** Never throws: it runs from timers and from the end of a turn. Unreadable limits admit nobody until the next check. */
  #drain(): void {
    if (this.#waiting.size) {
      try {
        const limits = this.#limits?.();
        for (const waiter of [...this.#waiting]) {
          if (limits && !this.#admits(waiter.provider, limits)) continue;
          this.#waiting.delete(waiter);
          waiter.grant();
        }
      } catch { /* the database may be closing; checked again below */ }
    }
    this.#watch();
  }

  #watch(): void {
    if (!this.#waiting.size) {
      clearInterval(this.#recheck);
      this.#recheck = undefined;
    } else if (!this.#recheck) {
      this.#recheck = setInterval(() => this.#drain(), recheckMs);
      this.#recheck.unref();
    }
  }
}

/** Shared by every agent of this process. Only the host configures it. */
export const agentSlots = new AgentSlots();
