/**
 * Rehearses the migration from versions 6 to 13 to the current one over an isolated copy of a real database, with synthetic goals,
 * plans, a simulated execution, a recovery and the records of isolation, approvals and audit (docs/metas.md).
 *
 *   npm run validate:goals -- --source "<pasta de dados>" [--json]
 *
 * Close Eleazar first. The source is only read, and the copy is removed at the end. No provider and no network.
 */
import { parseArgs } from "node:util";

import { safeFailure } from "../src/persistence/consumption-history.js";
import { ValidationError } from "./consumption-validation.js";
import { validateGoals } from "./goal-validation.js";

let json = process.argv.includes("--json");
const controller = new AbortController();
// The default action of Ctrl+C would end the process before the copy was removed.
for (const name of ["SIGINT", "SIGTERM"] as const) process.on(name, () => controller.abort());
try {
  const values = readArguments();
  json = values.json;
  const source = values.source || process.env.ELEAZAR_CONTROL_ROOM_DATA_DIR;
  if (!source) throw new ValidationError("invalid_usage", "Informe a pasta de dados em --source ou em ELEAZAR_CONTROL_ROOM_DATA_DIR.");
  const report = await validateGoals({ source, signal: controller.signal });
  if (json) console.log(JSON.stringify(report, null, 2));
  else {
    console.log(`Ensaio das metas: ${report.ok ? "APROVADO" : "REPROVADO"}`);
    for (const [name, passed] of Object.entries(report.checks)) console.log(`${passed ? "OK    " : "FALHOU"} ${name}`);
    console.log("\nMétricas");
    for (const [name, value] of Object.entries(report.metrics)) console.log(`  ${name}: ${value}`);
    console.log("\nTempos (ms)");
    for (const [name, value] of Object.entries(report.timesMs)) console.log(`  ${name}: ${value}`);
    console.log("\nA cópia temporária foi removida. Este ensaio não cria backup.");
  }
  if (!report.ok) process.exitCode = 1;
} catch (error) {
  const { code, message } = error instanceof ValidationError ? error : safeFailure(error);
  if (json) console.log(JSON.stringify({ formatVersion: 1, ok: false, code, message }, null, 2));
  else console.error(`${message} [${code}]`);
  process.exitCode = 1;
}

function readArguments() {
  try {
    return parseArgs({ options: { source: { type: "string" }, json: { type: "boolean", default: false } } }).values;
  } catch { throw new ValidationError("invalid_usage", "Uso: npm run validate:goals -- --source <pasta de dados> [--json]"); }
}
