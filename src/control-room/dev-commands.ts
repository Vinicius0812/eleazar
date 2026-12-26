import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";

import { scrubGroupApiKeys } from "../adapters/group-chat-http.js";
import type { ManagedCommand } from "./dev-supervisor.js";
import { controlRoomRestartExitCode } from "./host-maintenance.js";

/** Above the worst case of the host's own shutdown: 3 s to stop the work plus two steps of 1.5 s to end agents. */
const apiExitMs = 8_000;

/**
 * Commands of `npm run control-room`: the API (loopback, via tsx) and Vite, both started as plain
 * Node processes from their local entrypoints. tsx is loaded with `--import` instead of its CLI, which
 * would put another process between the launcher and the API and, on Windows, kill it on Ctrl+C. No shell, no npm wrapper, fixed arguments, so paths
 * with spaces need no quoting. Vite also gets `--strictPort` on top of the existing `strictPort`
 * in vite.config.ts, so a busy 5173 fails loudly instead of moving to a port the API's CORS rejects.
 */
export function resolveDevCommands(root: string): ManagedCommand[] {
  const uiRoot = join(root, "apps", "control-room");
  const tsxLoader = pathToFileURL(createRequire(join(root, "package.json")).resolve("tsx")).href;
  const vitePackage = createRequire(join(uiRoot, "package.json")).resolve("vite/package.json");
  const viteBin = (JSON.parse(readFileSync(vitePackage, "utf8")) as { bin: { vite: string } }).bin.vite;
  const uiEnv = { ...process.env };
  scrubGroupApiKeys(uiEnv);
  return [
    { name: "API", command: process.execPath, args: [`--import=${tsxLoader}`, "src/control-room/serve.ts"], cwd: root,
      env: { ...process.env, ELEAZAR_MANAGED_CONTROL_ROOM: "1" }, restartOnExitCode: controlRoomRestartExitCode, gracefulExitMs: apiExitMs },
    { name: "Vite", command: process.execPath, args: [join(dirname(vitePackage), viteBin), "--host", "127.0.0.1", "--port", "5173", "--strictPort"], cwd: uiRoot, env: uiEnv }
  ];
}
