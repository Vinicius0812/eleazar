/** A write to try; it receives the error of the previous alternative. */
export type PendingWrite = (problem: unknown) => void;

/**
 * Outcomes the database refused (disk full, file locked). The host keeps running, and they are tried again in the
 * background, so a passing failure never leaves a finished task or answer recorded as still in progress.
 */
export class PendingWrites {
  readonly #pending = new Map<string, readonly PendingWrite[]>();
  #timer: ReturnType<typeof setTimeout> | undefined;
  constructor(private readonly retryMs = 5_000) {}

  /** Tries each alternative in order until one is recorded. Never throws; false means it was left for later. */
  record(id: string, alternatives: readonly PendingWrite[]): boolean {
    let problem: unknown;
    for (const write of alternatives) {
      try {
        write(problem);
        this.#pending.delete(id);
        return true;
      } catch (error) { problem = error; }
    }
    if (!this.#pending.has(id)) console.error(`O resultado de ${id} nao pode ser gravado; nova tentativa em instantes: ${describeError(problem)}`);
    this.#pending.set(id, alternatives);
    if (this.#timer === undefined) {
      this.#timer = setTimeout(() => { this.#timer = undefined; this.flush(); }, this.retryMs);
      this.#timer.unref();
    }
    return false;
  }

  flush(): void {
    for (const [id, alternatives] of [...this.#pending]) this.record(id, alternatives);
  }

  /** Last attempt before the database closes. */
  close(): void {
    this.flush();
    clearTimeout(this.#timer);
    this.#timer = undefined;
    this.#pending.clear();
  }
}

export function describeError(error: unknown): string { return error instanceof Error ? error.message : String(error); }
