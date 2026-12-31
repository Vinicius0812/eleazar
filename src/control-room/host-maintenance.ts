import { randomUUID } from "node:crypto";

import { controlRoomProtocolVersion, type ControlRoomBackupResult, type ControlRoomHostInfo } from "../core/control-room-host.js";
import { conflict } from "../core/errors.js";

export const controlRoomRestartExitCode = 75;

export interface HostMaintenanceOptions {
  busy?: () => string[];
  restart?: () => void;
  backup?: () => Promise<ControlRoomBackupResult>;
  automaticBackupHours?: number;
  coordination?: boolean;
  automations?: boolean;
  goals?: boolean;
}

export class HostMaintenance {
  #requests = 0;
  #maintenance: string | null = null;
  readonly #instanceId = randomUUID();

  constructor(private readonly options: HostMaintenanceOptions = {}) {}

  matches(version: unknown, instance: unknown): boolean {
    return version === String(controlRoomProtocolVersion) && instance === this.#instanceId;
  }

  info(): ControlRoomHostInfo {
    const busy = this.#maintenance ? [this.#maintenance]
      : [...(this.#requests ? ["requisições em andamento"] : []), ...(this.options.busy?.() ?? [])];
    return {
      protocolVersion: controlRoomProtocolVersion,
      instanceId: this.#instanceId,
      nodeVersion: process.versions.node,
      capabilities: ["mutations", ...(this.options.restart ? ["restart"] : []), ...(this.options.backup ? ["backup"] : []),
        ...(this.options.coordination ? ["coordination"] : []), ...(this.options.automations ? ["automations"] : []),
        ...(this.options.goals ? ["goals"] : [])],
      busy,
      automaticBackupHours: this.options.automaticBackupHours ?? 0
    };
  }

  /**
   * For periodic work nobody is waiting for: it never blocks a backup or a restart, so it must not start, and must
   * stop at its next step, while this is true.
   */
  get inMaintenance(): boolean { return this.#maintenance !== null; }

  async request<T>(run: () => Promise<T>): Promise<T> {
    if (this.#maintenance) throw conflict("O servidor local está em manutenção. Aguarde e consulte o diagnóstico.");
    this.#requests++;
    try { return await run(); } finally { this.#requests--; }
  }

  async backup(): Promise<ControlRoomBackupResult> {
    if (!this.options.backup) throw conflict("Backup indisponível neste servidor.");
    this.#claim("backup em andamento");
    try { return await this.options.backup(); } finally { this.#maintenance = null; }
  }

  prepareRestart(): () => void {
    const restart = this.options.restart;
    if (!restart) throw conflict("Reinício assistido indisponível. Reinicie pelo terminal quando o servidor estiver ocioso.");
    this.#claim("reinício em andamento");
    return restart;
  }

  /** The host is ending: whatever is running will be stopped, and no new request is served. */
  close(): void { this.#maintenance = "encerramento em andamento"; }

  #claim(action: string): void {
    const blockers = this.info().busy;
    if (blockers.length) throw conflict(`Aguarde antes de continuar: ${blockers.join(", ")}.`);
    this.#maintenance = action;
  }
}

/** How often a due backup looks for an idle host. */
export const idleCheckMs = 15_000;

/**
 * One backup per interval. A backup that comes due while the host works waits for the first idle check instead of
 * being skipped, and the next interval counts from its end, so late ones never pile up. A failure waits for the
 * next interval. Returns how to stop it; the timer never keeps the process alive.
 */
export function scheduleAutomaticBackup(host: Pick<HostMaintenance, "info" | "backup">, intervalMs: number, report: (error: unknown) => void): () => void {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let stopped = false;
  const wait = (ms: number) => {
    if (stopped) return;
    timer = setTimeout(() => void attempt(), ms);
    timer.unref();
  };
  const attempt = async () => {
    try {
      if (host.info().busy.length) return wait(idleCheckMs);
      await host.backup();
    } catch (error) { report(error); }
    wait(intervalMs);
  };
  wait(intervalMs);
  return () => { stopped = true; clearTimeout(timer); };
}
