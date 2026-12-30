/**
 * Validates the import of the consumption history over an isolated copy of a real database (docs/contrato-consumo.md).
 *
 *   npm run validate:consumption -- --source "<pasta de dados>" [--output <pasta privada>] [--keep-copy] [--json]
 *
 * Close Eleazar first. The source is only read; the output has only numbers and codes. No provider and no network.
 */
import { join } from "node:path";
import { parseArgs } from "node:util";

import { describeReconciliation } from "../src/consumption-cli.js";
import { safeFailure } from "../src/persistence/consumption-history.js";
import { validateConsumption, ValidationError } from "./consumption-validation.js";

let json = process.argv.includes("--json");
try {
  const { values } = readArguments();
  json = values.json;
  const source = values.source || process.env.ELEAZAR_CONTROL_ROOM_DATA_DIR;
  if (!source) throw new ValidationError("invalid_usage", "Informe a pasta de dados em --source ou em ELEAZAR_CONTROL_ROOM_DATA_DIR.");
  const report = await validateConsumption({ source, output: values.output ?? join(import.meta.dirname, "..", "validacao-local"), keepCopy: values["keep-copy"] });
  if (json) console.log(JSON.stringify(report, null, 2));
  else {
    console.log(`Validação do consumo: ${report.ok ? "APROVADA" : "REPROVADA"}`);
    for (const [name, passed] of Object.entries(report.checks)) console.log(`${passed ? "OK    " : "FALHOU"} ${name}`);
    console.log("\nMétricas");
    for (const [name, value] of Object.entries(report.metrics)) console.log(`  ${name}: ${value}`);
    console.log("\nTempos (ms)");
    for (const [name, value] of Object.entries(report.timesMs)) console.log(`  ${name}: ${value}`);
    console.log(`\n${describeReconciliation(report.reconciliation)}\n\nBackup preservado em ${report.folder}/original, dentro da pasta de saída.`);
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
    return parseArgs({ options: { source: { type: "string" }, output: { type: "string" }, "keep-copy": { type: "boolean", default: false }, json: { type: "boolean", default: false } } });
  } catch { throw new ValidationError("invalid_usage", "Uso: npm run validate:consumption -- --source <pasta de dados> [--output <pasta privada>] [--keep-copy] [--json]"); }
}
