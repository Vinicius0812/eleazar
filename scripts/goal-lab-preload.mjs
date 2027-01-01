// Loaded with `--import` only in the servers started by the validations. Whatever would start the Claude bridge or its CLI
// starts the simulated one instead, so the real engine of goals runs without a model. The product has no switch for this.
import childProcess from "node:child_process";
import { syncBuiltinESMExports } from "node:module";
import { fileURLToPath } from "node:url";

const journal = process.env.ELEAZAR_LAB_JOURNAL;
if (!journal) throw new Error("Use este arquivo somente pelos ensaios do Eleazar.");
const agent = fileURLToPath(new URL("./simulated-claude.mjs", import.meta.url));
const bridge = /[\\/]claude-agent-acp[\\/]dist[\\/]index\.js$/i;
const cli = /(?:^|[\\/])claude(?:\.exe)?$/i;

const { spawn } = childProcess;
childProcess.spawn = (command, args, ...rest) => {
  if (Array.isArray(args) && bridge.test(args[0] ?? "")) return spawn(process.execPath, [agent, "--journal", journal], ...rest);
  if (cli.test(command)) return spawn(process.execPath, [agent, "--cli", ...(Array.isArray(args) ? args : [])], ...(Array.isArray(args) ? rest : [args, ...rest]));
  return spawn(command, args, ...rest);
};
syncBuiltinESMExports();
