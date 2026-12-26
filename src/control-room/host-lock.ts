import { mkdirSync } from "node:fs";
import { createServer } from "node:net";
import { join } from "node:path";

import Database from "better-sqlite3";

export const hostLockName = "host.lock";

export interface HostLock { release(): void }

/**
 * Exclusive ownership of a data directory, taken before the database is opened, migrated or recovered.
 * The operating system holds it for the life of the process: a transaction kept open on a separate, empty
 * SQLite file. A crashed host leaves nothing to clean, and there is no PID that could belong to someone else.
 * `waitMs` tolerates a previous host that is still closing its files.
 */
export function acquireHostLock(directory: string, waitMs = 1_000): HostLock {
  mkdirSync(directory, { recursive: true });
  const db = new Database(join(directory, hostLockName), { timeout: waitMs });
  try { db.exec("BEGIN EXCLUSIVE"); }
  catch (error) {
    db.close();
    if (!(error instanceof Error && "code" in error && typeof error.code === "string" && error.code.startsWith("SQLITE_BUSY"))) throw error;
    throw new Error(`Outro Eleazar já está usando os dados em ${directory}. Feche a outra janela ou servidor antes de abrir este. Nada foi alterado.`);
  }
  // Closing the connection rolls back the empty transaction; repeated calls are harmless.
  return { release: () => { db.close(); } };
}

/** Fails before any recovery when the API could not listen anyway, for instance with a host of an earlier version running. */
export function assertPortFree(port: number): Promise<void> {
  return new Promise((resolve, reject) => {
    const probe = createServer((socket) => socket.destroy());
    probe.once("error", (error) => reject(listenError(error, port)));
    probe.listen(port, "127.0.0.1", () => probe.close(() => resolve()));
  });
}

export function listenError(error: Error, port: number): Error {
  return "code" in error && error.code === "EADDRINUSE"
    ? new Error(`A porta ${port} já está em uso por outro programa ou outro Eleazar. Feche-o ou escolha outra em ELEAZAR_CONTROL_ROOM_PORT.`)
    : new Error(`Não foi possível abrir a porta ${port}: ${error.message}`);
}
