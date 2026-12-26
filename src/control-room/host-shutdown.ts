/** The desktop ends the backend by force after 8 s (backend.mjs), so everything here must fit below that. */
const stopMs = 3_000;
const processMs = 1_500;

export interface HostShutdown {
  /** Refuse new work, record the interruption and stop what is running. They run together. */
  stop: ReadonlyArray<() => Promise<unknown>>;
  /** Ends the agents still alive, waiting up to `timeoutMs` for each step; returns the PIDs that did not confirm. */
  endProcesses(timeoutMs: number): Promise<number[]>;
  /** Last writes and releases, in order. One failure never skips the next. */
  finish: ReadonlyArray<() => void>;
  warn?(message: string): void;
}

/** Ends the host without leaving agents behind, always within a bounded time. Resolves with the exit code. */
export async function shutDownHost({ stop, endProcesses, finish, warn = console.error }: HostShutdown): Promise<number> {
  let limit: ReturnType<typeof setTimeout> | undefined;
  const stopped = Promise.allSettled(stop.map(async (step) => step()));
  await Promise.race([stopped, new Promise<void>((resolve) => { limit = setTimeout(resolve, stopMs); })]);
  clearTimeout(limit);
  let code = 0;
  const alive = await endProcesses(processMs).catch(() => [0]);
  if (alive.length) {
    code = 1;
    warn(`Processos de agente não confirmaram o encerramento: ${alive.filter(Boolean).join(", ") || "desconhecidos"}.`);
  }
  for (const step of finish) {
    try { step(); } catch (error) { code = 1; warn(`Falha ao encerrar: ${error instanceof Error ? error.message : String(error)}`); }
  }
  return code;
}
