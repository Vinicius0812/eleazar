import { randomUUID } from "node:crypto";

import { controlRoomProtocolVersion, type ControlRoomBackupResult, type ControlRoomHostInfo } from "../core/control-room-host.js";

export const controlRoomRestartExitCode = 75;

export interface HostMaintenanceOptions {
  busy?: () => string[];
  restart?: () => void;
  backup?: () => Promise<ControlRoomBackupResult>;
  automaticBackupHours?: number;
  coordination?: boolean;
}

function conflict(message: string): Error { return Object.assign(new Error(message), { statusCode: 409 }); }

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
        ...(this.options.coordination ? ["coordination"] : [])],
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
