import { spawn, type ChildProcess } from "node:child_process";

export interface TerminateOptions {
  /**
   * True only when the child was spawned with `detached: true` on POSIX, so it leads its own
   * process group and the whole group can be signalled. Otherwise only the child itself is killed.
   */
  groupIsolated?: boolean;
  /** Upper bound for taskkill and for waiting on the child's exit. Defaults to 3 seconds. */
  timeoutMs?: number;
  /** Test seam: replaces the platform kill action. Production code uses the default. */
  killTree?: (child: ChildProcess, pid: number, groupIsolated: boolean, timeoutMs: number) => Promise<void>;
}

const defaultTimeoutMs = 3_000;

export function hasExited(child: ChildProcess): boolean {
  return child.exitCode !== null || child.signalCode !== null;
}

/**
 * Stops a child this process spawned, together with its descendants, and resolves only once that
 * child has really exited. If it is still alive after the bounded wait, it rejects with an error
 * naming the PID instead of reporting success.
 *
 * It only ever targets `child.pid`: `taskkill /PID <pid> /T /F` on Windows, or the child's own
 * isolated process group on POSIX. It never kills by name or port. Calling it again is harmless.
 *
 * Limits (the agents of the host on Windows go through `AgentTreeGuard`, which does not have them):
 * - A child that already exited is a no-op. Descendants it left behind are NOT reached: Windows
 *   `/T` needs the parent to exist, and on POSIX the group may outlive its leader.
 * - Success is confirmed for the child itself. Descendants are covered by `/T` or the group kill
 *   issued while the child was alive, not verified one by one.
 */
export async function terminateProcessTree(child: ChildProcess, options: TerminateOptions = {}): Promise<void> {
  const timeoutMs = options.timeoutMs ?? defaultTimeoutMs;
  const pid = child.pid;
  if (hasExited(child) || !pid) return;
  const exited = waitForExit(child);
  let limit: ReturnType<typeof setTimeout> | undefined;
  try {
    await (options.killTree ?? killTree)(child, pid, options.groupIsolated === true, timeoutMs);
    if (!hasExited(child)) child.kill();
    await Promise.race([exited.promise, new Promise<void>((resolve) => { limit = setTimeout(resolve, timeoutMs); })]);
    if (!hasExited(child)) throw new Error(`O processo filho PID ${pid} nao encerrou em ${timeoutMs} ms.`);
  } finally {
    if (limit) clearTimeout(limit);
    exited.dispose();
  }
}

/** How the end of an agent and of everything it started was checked. */
export interface TreeEnd {
  /** False when the processes could not be read, so nothing is known about the descendants. */
  verified: boolean;
  /** Processes of the agent still running after every attempt. */
  survivors: number[];
}

/** Follows each agent and its descendants by PID and creation time, which a reused PID never repeats. */
export interface AgentTreeGuard {
  /** The operating system ends everything this host started when the host ends, even by a crash. */
  readonly contained: boolean;
  track(child: ChildProcess): void;
  /** Ends what is left of the agent and checks it. Safe to repeat, also after the agent exited. */
  end(child: ChildProcess): Promise<TreeEnd>;
}

const survivorRetryMs = 5_000;

/**
 * Agent processes alive in this host, whoever started them (task, chat, coordination, catalog). The host
 * closes it on shutdown, so none keeps writing after it, including callers that stopped waiting for the agent.
 */
export class ProcessRegistry {
  readonly #children = new Map<ChildProcess, boolean>();
  #closed = false;
  #guard: AgentTreeGuard | null = null;
  #ready: Promise<unknown> | null = null;

  get size(): number { return this.#children.size; }

  /** No agent starts before `ready`: what a previous host left behind is dealt with first. */
  useGuard(guard: AgentTreeGuard | null, ready: Promise<unknown> | null = null): void {
    this.#guard = guard;
    if (!ready) { this.#ready = null; return; }
    const pending: Promise<unknown> = ready.catch(() => undefined).then(() => { if (this.#ready === pending) this.#ready = null; });
    this.#ready = pending;
  }

  /** Null when there is nothing to wait for. */
  get ready(): Promise<unknown> | null { return this.#ready; }

  /** Options for `terminateProcessTree`. Without a guard, the platform action is used. */
  guarded(child: ChildProcess): Pick<TerminateOptions, "killTree"> {
    const guard = this.#guard;
    if (!guard) return {};
    // On shutdown there is no time to enumerate: the system ends the descendants together with this process.
    if (this.#closed && guard.contained) return { killTree: async () => { child.kill(); } };
    return { killTree: async (target, pid, groupIsolated, timeoutMs) => {
      if (!(await guard.end(target)).verified && !hasExited(target)) await killTree(target, pid, groupIsolated, timeoutMs);
    } };
  }

  /** After the agent exited: throws while something it started is still running. */
  async confirmEnd(child: ChildProcess): Promise<void> {
    if (!this.#guard || (this.#closed && this.#guard.contained)) return;
    const { survivors } = await this.#guard.end(child);
    if (survivors.length) throw new Error(`Processos iniciados pelo agente não encerraram: PID ${survivors.join(", ")}.`);
  }

  /** Settles when the agent and what it started are gone, however long they resist. */
  async whenEnded(child: ChildProcess): Promise<void> {
    if (!hasExited(child)) await new Promise<void>((resolve) => { child.once("exit", () => resolve()); });
    while (this.#guard && (await this.#guard.end(child)).survivors.length) {
      await new Promise<void>((resolve) => { setTimeout(resolve, survivorRetryMs).unref(); });
    }
  }

  /** Called right before spawning: a process created after the close would escape it. */
  assertOpen(): void {
    if (this.#closed) throw new Error("O Eleazar está encerrando; nenhum agente novo pode ser iniciado.");
  }

  track(child: ChildProcess, groupIsolated: boolean): void {
    this.#children.set(child, groupIsolated);
    const forget = () => { this.#children.delete(child); };
    child.once("exit", forget);
    child.once("error", () => { if (!child.pid) forget(); }); // it never started
    this.#guard?.track(child);
  }

  /** Ends every tracked tree and returns the PIDs that did not confirm their exit in time. */
  async close(timeoutMs = defaultTimeoutMs): Promise<number[]> {
    this.#closed = true;
    const children = [...this.#children];
    // Without containment the platform action is used: checking every descendant may not fit in the time of a shutdown.
    const action = (child: ChildProcess) => this.#guard?.contained ? this.guarded(child) : {};
    const results = await Promise.allSettled(children.map(([child, groupIsolated]) => terminateProcessTree(child, { groupIsolated, timeoutMs, ...action(child) })));
    return results.flatMap((result, index) => result.status === "rejected" ? [children[index]![0].pid ?? 0] : []);
  }
}

export const agentProcesses = new ProcessRegistry();

async function killTree(child: ChildProcess, pid: number, groupIsolated: boolean, timeoutMs: number): Promise<void> {
  if (process.platform === "win32") return runTaskkill(pid, timeoutMs);
  if (groupIsolated) {
    try { process.kill(-pid, "SIGKILL"); return; } catch { /* fall back to the child alone */ }
  }
  child.kill("SIGKILL");
}

function waitForExit(child: ChildProcess): { promise: Promise<void>; dispose(): void } {
  let listener = () => {};
  const promise = new Promise<void>((resolve) => { listener = resolve; child.once("exit", listener); });
  return { promise, dispose: () => { child.off("exit", listener); } };
}

function runTaskkill(pid: number, timeoutMs: number): Promise<void> {
  return new Promise<void>((done) => {
    const killer = spawn("taskkill.exe", ["/PID", String(pid), "/T", "/F"], { stdio: "ignore", shell: false, windowsHide: true });
    const timer = setTimeout(() => { killer.kill(); finish(); }, timeoutMs);
    function finish() { clearTimeout(timer); killer.off("exit", finish); done(); }
    killer.on("error", finish); // stays attached so a late error never becomes an unhandled event
    killer.once("exit", finish);
  });
}
