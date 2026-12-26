import { spawn, type ChildProcess, type SpawnOptions } from "node:child_process";

import { hasExited, terminateProcessTree } from "../adapters/process-tree.js";

export interface ManagedCommand {
  name: string;
  /** Executable, normally `process.execPath`. Never run through a shell. */
  command: string;
  /** Fixed arguments; nothing user-provided is interpolated. */
  args: string[];
  cwd: string;
  env?: NodeJS.ProcessEnv;
  restartOnExitCode?: number;
  /**
   * The command ends by itself when its IPC channel closes (Windows has no signal for that), and gets this
   * long to do it. Only after the limit is its own tree ended by force.
   */
  gracefulExitMs?: number;
}

export interface SignalSource {
  on(signal: "SIGINT" | "SIGTERM", listener: () => void): unknown;
  off(signal: "SIGINT" | "SIGTERM", listener: () => void): unknown;
}

export interface SupervisorOptions {
  commands: ManagedCommand[];
  log?: (line: string) => void;
  signals?: SignalSource;
  /** Injection points for tests. */
  spawnProcess?: (command: string, args: string[], options: SpawnOptions) => ChildProcess;
  terminate?: typeof terminateProcessTree;
  /** stdio for children; `inherit` for the real launcher. */
  stdio?: SpawnOptions["stdio"];
}

const ignoreLateError = () => undefined;

/** Waits for the child's own exit, up to the limit. */
function exitsWithin(child: ChildProcess, limitMs: number): Promise<boolean> {
  return new Promise((resolve) => {
    const finish = () => { clearTimeout(timer); child.off("exit", finish); resolve(hasExited(child)); };
    const timer = setTimeout(finish, limitMs);
    child.once("exit", finish);
  });
}

/**
 * Runs the given commands together and stops them together. A signal, a startup failure or the
 * unexpected exit stops only the processes spawned here, and the returned promise resolves with
 * the exit code after every cleanup has settled.
 *
 * Signal handlers stay installed (and idempotent) until the cleanup is finished, so a second
 * Ctrl+C cannot fall back to Node's default action and kill the launcher mid-cleanup. If a child
 * cannot be confirmed as stopped, the exit code is non-zero and the PID is logged.
 *
 * Scope of the tree guarantee: children that are alive when the shutdown starts are stopped with
 * their descendants. Descendants left behind by a child that had already exited on its own are
 * not tracked or killed (no PID enumeration is attempted).
 */
export function superviseProcesses(options: SupervisorOptions): Promise<number> {
  const log = options.log ?? ((line: string) => console.error(line));
  const signals: SignalSource = options.signals ?? process;
  const launch = options.spawnProcess ?? spawn;
  const terminate = options.terminate ?? terminateProcessTree;
  const isolated = process.platform !== "win32";
  const children: Array<{ name: string; child: ChildProcess; gracefulExitMs: number; detach(): void }> = [];

  async function end({ name, child, gracefulExitMs }: (typeof children)[number]): Promise<void> {
    if (gracefulExitMs > 0 && child.pid && !hasExited(child)) {
      if (child.connected) child.disconnect();
      if (await exitsWithin(child, gracefulExitMs)) {
        if (child.exitCode !== 0) throw new Error(`saiu com ${child.signalCode ?? `codigo ${child.exitCode}`}; confira no log se algum processo ficou aberto.`);
        return;
      }
      log(`[control-room] ${name} nao encerrou em ${gracefulExitMs} ms; encerrando a arvore do PID ${child.pid} a forca.`);
    }
    await terminate(child, { groupIsolated: isolated });
  }

  return new Promise<number>((resolve) => {
    let stopping: Promise<void> | null = null;
    let exitCode = 0;
    const onInterrupt = () => { void stop(0, "Encerrando por sinal do operador (SIGINT)."); };
    const onTerminate = () => { void stop(0, "Encerrando por SIGTERM."); };

    function stop(code: number, reason: string): Promise<void> {
      if (stopping) return stopping; // idempotent: later signals and exits share the same cleanup
      exitCode = code;
      log(`[control-room] ${reason}`);
      stopping = Promise.allSettled(children.map(end))
        .then((results) => {
          results.forEach((result, index) => {
            if (result.status === "rejected") {
              const reasonText = result.reason instanceof Error ? result.reason.message : String(result.reason);
              log(`[control-room] ${children[index]?.name ?? "processo"}: falha ao encerrar: ${reasonText}`);
              if (exitCode === 0) exitCode = 1;
            }
          });
        })
        .finally(() => {
          signals.off("SIGINT", onInterrupt);
          signals.off("SIGTERM", onTerminate);
          for (const entry of children) entry.detach();
          resolve(exitCode);
        });
      return stopping;
    }

    signals.on("SIGINT", onInterrupt);
    signals.on("SIGTERM", onTerminate);

    for (const spec of options.commands) {
      if (stopping) break;
      start(spec);
    }

    function start(spec: ManagedCommand, replacement = false) {
      let child: ChildProcess;
      const base = options.stdio ?? "inherit";
      const stdio: SpawnOptions["stdio"] = spec.gracefulExitMs ? [...(Array.isArray(base) ? base : [base, base, base]), "ipc"] : base;
      try {
        child = launch(spec.command, spec.args, { cwd: spec.cwd, ...(spec.env ? { env: spec.env } : {}), stdio, shell: false, windowsHide: true, detached: isolated });
      } catch (error) {
        const detail = `${spec.name} nao pode ser iniciado: ${error instanceof Error ? error.message : String(error)}`;
        if (replacement) log(`[control-room] ${detail}. Reinicie manualmente quando puder.`);
        else void stop(1, detail);
        return;
      }
      const onError = (error: Error) => {
        const detail = `${spec.name} falhou ao iniciar: ${error.message}`;
        if (replacement) {
          forget();
          log(`[control-room] ${detail}. Reinicie manualmente quando puder.`);
        } else void stop(1, detail);
      };
      const onExit = (code: number | null, signal: NodeJS.Signals | null) => {
        if (stopping) return;
        if (signal === null && code === spec.restartOnExitCode) {
          forget();
          log(`[control-room] Reiniciando ${spec.name} após encerramento controlado.`);
          start(spec, true);
          return;
        }
        const failed = code !== 0 || signal !== null;
        const detail = `${spec.name} encerrou ${failed ? `com falha (${signal ?? `codigo ${code}`})` : "inesperadamente"}`;
        if (replacement) {
          forget();
          log(`[control-room] ${detail}. Reinicie manualmente quando puder.`);
        } else void stop(code ?? 1, `${detail}; parando os demais processos.`);
      };
      child.on("error", onError);
      child.once("exit", onExit);
      const entry = {
        name: spec.name,
        child,
        gracefulExitMs: spec.gracefulExitMs ?? 0,
        // After cleanup our listeners go away; a no-op error listener keeps a late error from crashing the launcher.
        detach: () => { child.off("error", onError); child.off("exit", onExit); child.on("error", ignoreLateError); }
      };
      children.push(entry);
      function forget() {
        children.splice(children.indexOf(entry), 1);
        entry.detach();
      }
    }
  });
}
