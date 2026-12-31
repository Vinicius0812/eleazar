import { existsSync } from "node:fs";
import { join, resolve } from "node:path";

import Database from "better-sqlite3";

import type { ConsumptionSink } from "./core/consumption.js";
import { consumptionSchemaVersion, currentSchemaVersion, NewerDatabaseError, schemaVersion } from "./persistence/control-room-migrations.js";
import { SqliteConsumptionStore } from "./persistence/sqlite-consumption-store.js";
import { SqliteControlRoomStore } from "./persistence/sqlite-control-room-store.js";

/**
 * Where the terminal commands record what they consume: the Control Room database of the configured data folder.
 * `ELEAZAR_CLI_CONSUMPTION=off` records nothing and applies no local budget, for simulations and benchmarks.
 *
 * The database may belong to a host that is running, so it is only opened for each write and never migrated here. Without
 * `ELEAZAR_CONTROL_ROOM_DATA_DIR` a missing database is not created either: the command may be inside any repository.
 * What prevents the record is thrown, and the recorder turns it into one warning.
 */
export function cliConsumption(root: string, env: NodeJS.ProcessEnv = process.env): ConsumptionSink | undefined {
  if (env.ELEAZAR_CLI_CONSUMPTION?.trim().toLowerCase() === "off") return undefined;
  const configured = env.ELEAZAR_CONTROL_ROOM_DATA_DIR;
  const path = join(resolve(root, configured || ".eleazar"), "control-room.sqlite");
  return {
    // A database that is missing or from another version has no active budget here; `record` tells why it cannot be used.
    refusal(call) {
      if (!existsSync(path)) return null;
      const db = new Database(path, { readonly: true, fileMustExist: true });
      try {
        const version = schemaVersion(db);
        return version >= consumptionSchemaVersion && version <= currentSchemaVersion ? new SqliteConsumptionStore(db).refusal(call) : null;
      } finally { db.close(); }
    },
    record(records) {
      if (!existsSync(path)) {
        if (!configured) throw new Error("esta pasta não tem um banco do Control Room. Defina ELEAZAR_CONTROL_ROOM_DATA_DIR para registrar.");
        new SqliteControlRoomStore(path).close();
      }
      const db = new Database(path, { fileMustExist: true });
      try {
        const version = schemaVersion(db);
        if (version > currentSchemaVersion) throw new NewerDatabaseError(version, currentSchemaVersion);
        if (version < consumptionSchemaVersion) throw new Error("o banco é de uma versão anterior. Faça um backup e abra o Control Room uma vez para atualizá-lo.");
        new SqliteConsumptionStore(db).record(records);
      } finally { db.close(); }
    }
  };
}
