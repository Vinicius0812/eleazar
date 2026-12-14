import { resolve } from "node:path";
import { parseArgs } from "node:util";

import { createControlRoomBackup, restoreControlRoomBackup, verifyControlRoomBackup } from "../persistence/control-room-backup.js";

try {
  const { positionals, values } = parseArgs({ allowPositionals: true, options: { json: { type: "boolean" } } });
  const [command, source, target] = positionals;
  const state = resolve(process.env.ELEAZAR_CONTROL_ROOM_DATA_DIR || ".eleazar");
  const result = command === "backup" && positionals.length === 1
    ? await createControlRoomBackup(resolve(state, "control-room.sqlite"), resolve(state, "backups"))
    : command === "verify" && source && positionals.length === 2
      ? await verifyControlRoomBackup(source)
      : command === "restore" && source && target && positionals.length === 3
        ? await restoreControlRoomBackup(source, target)
        : null;
  if (!result) throw new Error("Uso: npm run data -- backup | verify <backup> | restore <backup> <pasta-nova> [--json]");
  console.log(values.json ? JSON.stringify(result) : `${result.path} (${result.attachments} anexos)`);
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
}
