/**
 * Manual smoke of the supervised execution on Windows with the real Claude, the only provider with a restricted Area session.
 *
 *   npm run smoke:goal-execution -- --send-prompt [--timeout-seconds 180] [--json]
 *
 * It sends exactly one prompt, to an announced Haiku, with the session the CLI already has. Without --send-prompt nothing is started.
 */
import { parseArgs } from "node:util";

import { agentProcesses } from "../src/adapters/process-tree.js";
import { createEleazar } from "../src/create-eleazar.js";
import { smokeGoalExecution } from "./goal-execution-smoke.js";

const { values } = parseArgs({ options: { "send-prompt": { type: "boolean" }, "timeout-seconds": { type: "string" }, json: { type: "boolean" } } });
const seconds = Number(values["timeout-seconds"] ?? 180);
if (!Number.isInteger(seconds) || seconds < 30 || seconds > 300) throw new Error("--timeout-seconds deve ser um inteiro entre 30 e 300.");

const refuse = (reason: string, detail: string) => {
  console.log(values.json ? JSON.stringify({ formatVersion: 1, ok: false, reason, detail }) : detail);
  process.exitCode = 2;
};
if (values["send-prompt"] !== true) {
  refuse("opt_in_required", "Nada foi iniciado. Acrescente --send-prompt para enviar um único prompt ao Claude Haiku com a conta já conectada no CLI (usa cota).");
} else if (process.platform !== "win32") {
  refuse("windows_only", "Nada foi iniciado. Este smoke só vale no Windows.");
} else {
  const stop = new AbortController();
  const cancel = () => stop.abort();
  const timer = setTimeout(cancel, seconds * 1_000);
  // The default action would end the process before the cleanup.
  for (const name of ["SIGINT", "SIGTERM"] as const) process.on(name, cancel);
  try {
    const registration = createEleazar().registry.get("claude");
    if (!registration) throw new Error("Claude ausente do registro.");
    const report = await smokeGoalExecution({ registration, signal: stop.signal, timeoutMinutes: Math.ceil(seconds / 60),
      endProcesses: async () => (await agentProcesses.close(5_000)).length === 0 && agentProcesses.size === 0 });
    console.log(values.json ? JSON.stringify(report) : `Smoke da execução: ${report.ok ? "APROVADO" : `NÃO APROVADO (${report.reason})`}\n${JSON.stringify(report, null, 2)}`);
    process.exitCode = report.ok ? 0 : 1;
  } catch {
    // The original error could quote a path.
    console.log(values.json ? JSON.stringify({ formatVersion: 1, ok: false, reason: "error", detail: null }) : "Smoke da execução: NÃO APROVADO (error)");
    process.exitCode = 1;
  } finally { clearTimeout(timer); }
}
