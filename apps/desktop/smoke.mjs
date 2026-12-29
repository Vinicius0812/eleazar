import { spawnSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import assert from "node:assert/strict";

const options = process.argv.slice(2);
assert.ok(options.every(option => option === "--real-tray"), "Uso: smoke.mjs [--real-tray]");
const trayArgs = options.length ? ["--eleazar-smoke-tray"] : [];
const dir = mkdtempSync(join(tmpdir(), "eleazar-smoke-"));
/** Runs the packaged app over its own empty data folder. */
function run(name, stdio) {
  const root = join(dir, name);
  mkdirSync(root);
  // On Windows, windowsHide also makes the first ShowWindow of the app hide its window, so the real tray test goes without it.
  const result = spawnSync(join(dir, "app/Eleazar.exe"), ["--eleazar-smoke", ...trayArgs],
    { cwd: root, env: { ...process.env, ELEAZAR_SMOKE_ROOT: root }, timeout: 120000, windowsHide: !trayArgs.length, encoding: "utf8", stdio });
  if (result.error) throw result.error;
  const files = readdirSync(root, { recursive: true });
  return { ...result, files, log: files.filter(path => path.endsWith("desktop.log")).map(path => readFileSync(join(root, path), "utf8")).join("") };
}
try {
  // The source tree's node_modules must never mask a missing packaged dependency.
  cpSync(join(import.meta.dirname, "release/win-unpacked"), join(dir, "app"), {
    recursive: true, filter: path => !path.endsWith(".log")
  });
  const opened = run("aberto", "inherit");
  assert.equal(opened.status, 0, "Falha no teste do aplicativo. Veja a etapa e a saída do servidor acima e confira as portas 4173 e 4317.");
  assert.ok(opened.files.some(path => path.endsWith("control-room.sqlite")));
  assert.ok(opened.files.some(path => path.endsWith("desktop-preferences.json")), "As preferências não foram gravadas na pasta temporária.");
  assert.match(opened.log, /iniciado/, "O registro do aplicativo não foi criado.");
  assert.match(opened.log, /respondendo após reinício automático/, "O registro não guardou a recuperação do servidor.");
  if (trayArgs.length) assert.match(opened.log, /Bandeja: hidden[^]*Bandeja: shown/, "O registro não guardou a ida e a volta da bandeja.");

  // Simulated failure: another program holds the port of the local server.
  const busy = createServer();
  await new Promise((resolve, reject) => busy.once("error", reject).listen(4317, "127.0.0.1", resolve));
  let refused;
  try { refused = run("recusado", "pipe"); } finally { busy.close(); }
  assert.equal(refused.status, 1, "Com a porta 4317 ocupada, o aplicativo deveria encerrar com falha.");
  assert.match(refused.stderr, /Causa: [^]*4317[^]*desktop\.log/, "A falha simulada não mostrou a causa e o caminho do registro:\n" + refused.stderr);
  assert.match(refused.log, /\[servidor\][^\n]*4317/, "O registro não guardou a causa da falha simulada.");
  console.log("Eleazar OK: interface isolada, API, SQLite temporário, editor Monaco e registro de falhas.");
} finally {
  rmSync(dir, { force: true, recursive: true, maxRetries: 5 });
}
