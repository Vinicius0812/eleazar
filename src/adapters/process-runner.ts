import { spawn } from "node:child_process";

import { terminateProcessTree } from "./process-tree.js";

export interface ProcessResult {
  exitCode: number | null;
  stdout: string;
  stderr: string;
  durationMs: number;
  timedOut: boolean;
}

export interface ProcessOptions {
  cwd?: string;
  timeoutMs?: number;
  stdin?: string;
  env?: NodeJS.ProcessEnv;
  maxOutputBytes?: number;
}

/** After the tree was ended, how long the output already written may still take to arrive. */
const outputGraceMs = 250;

/**
 * Runs a command without a shell. Past `timeoutMs`, or past the output limit, the whole tree is ended and the call
 * settles within a bounded wait, even if a descendant that outlived its parent still holds the output open.
 */
export async function runProcess(
  command: string,
  args: readonly string[],
  options: ProcessOptions = {}
): Promise<ProcessResult> {
  const startedAt = Date.now();
  // On POSIX the child leads its own group, so its descendants can be ended with it.
  const groupIsolated = process.platform !== "win32";

  return await new Promise<ProcessResult>((resolve, reject) => {
    const child = spawn(command, args, {
      cwd: options.cwd,
      env: options.env ?? process.env,
      shell: false,
      stdio: "pipe",
      windowsHide: true,
      detached: groupIsolated
    });

    let stdout = "";
    let stderr = "";
    let timedOut = false;
    let stdinError: Error | undefined;
    let outputBytes = 0;
    let outputTooLarge = false;
    let stopping = false;
    let settled = false;
    let grace: ReturnType<typeof setTimeout> | undefined;

    function acceptOutput(chunk: string): boolean {
      if (!options.maxOutputBytes) return true;
      if (outputTooLarge) return false;
      outputBytes += Buffer.byteLength(chunk, "utf8");
      if (outputBytes <= options.maxOutputBytes) return true;
      outputTooLarge = true;
      stop();
      return false;
    }

    /** Normally `close` follows the end of the tree; a descendant that escaped it must not hold the caller. */
    function stop(): void {
      if (stopping || settled) return;
      stopping = true;
      void terminateProcessTree(child, { groupIsolated }).catch(() => undefined).then(() => {
        if (!settled) grace = setTimeout(() => settle(child.exitCode), outputGraceMs);
      });
    }

    function settle(exitCode: number | null, error?: Error): void {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      clearTimeout(grace);
      child.stdin.destroy();
      child.stdout.destroy();
      child.stderr.destroy();
      if (error) return reject(error);
      if (outputTooLarge) return reject(new Error("O subprocesso excedeu o limite de saida."));
      if (stdinError && exitCode === 0) return reject(stdinError);
      resolve({ exitCode, stdout, stderr, durationMs: Date.now() - startedAt, timedOut });
    }

    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      if (acceptOutput(chunk)) stdout += chunk;
    });
    child.stderr.on("data", (chunk: string) => {
      if (acceptOutput(chunk)) stderr += chunk;
    });
    child.stdin.on("error", (error) => { stdinError = error; });

    const timeout = options.timeoutMs
      ? setTimeout(() => {
          timedOut = true;
          stop();
        }, options.timeoutMs)
      : undefined;

    // Without a PID it never started. Otherwise only a signal failed, and `stop` already bounds the wait.
    child.on("error", (error) => { if (!child.pid) settle(null, error); });
    child.on("close", (exitCode) => settle(exitCode));

    child.stdin.end(options.stdin);
  });
}
