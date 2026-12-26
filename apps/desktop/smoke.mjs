import { spawnSync } from "node:child_process";
import { cpSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import assert from "node:assert/strict";

const dir = mkdtempSync(join(tmpdir(), "eleazar-smoke-"));
try {
  // The source tree's node_modules must never mask a missing packaged dependency.
  cpSync(join(import.meta.dirname, "release/win-unpacked"), join(dir, "app"), {
    recursive: true, filter: path => !path.endsWith(".log")
  });
  const result = spawnSync(join(dir, "app/Eleazar.exe"), ["--eleazar-smoke"],
    { cwd: dir, env: { ...process.env, ELEAZAR_SMOKE_ROOT: dir }, timeout: 60000, windowsHide: true, stdio: "inherit" });
  if (result.error) throw result.error;
  assert.equal(result.status, 0, "Falha no teste do aplicativo. Veja a etapa e a saída do servidor acima e confira as portas 4173 e 4317.");
  assert.ok(readdirSync(dir, { recursive: true }).some(path => path.endsWith("control-room.sqlite")));
  console.log("Eleazar OK: interface isolada, API, SQLite temporário e editor Monaco.");
} finally {
  rmSync(dir, { force: true, recursive: true, maxRetries: 5 });
}
