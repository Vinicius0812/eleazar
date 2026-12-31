/**
 * Manual smoke of the automatic planning with the real Claude, the only built-in ACP provider with a session without tools.
 *
 *   npm run smoke:goal-planner -- --send-prompt [--model <id>] [--timeout-seconds 180] [--json]
 *
 * It sends exactly one prompt with the session the CLI already has. Without --send-prompt nothing is started.
 */
import { parseArgs } from "node:util";

import { agentProcesses } from "../src/adapters/process-tree.js";
import { createEleazar } from "../src/create-eleazar.js";
import { smokeGoalPlanner } from "./goal-planner-smoke.js";

const { values } = parseArgs({ options: { "send-prompt": { type: "boolean" }, model: { type: "string" }, "timeout-seconds": { type: "string" }, json: { type: "boolean" } } });
const seconds = Number(values["timeout-seconds"] ?? 180);
if (!Number.isInteger(seconds) || seconds < 30 || seconds > 300) throw new Error("--timeout-seconds deve ser um inteiro entre 30 e 300.");

if (values["send-prompt"] !== true) {
  const detail = "Nada foi iniciado. Acrescente --send-prompt para enviar um único prompt ao Claude com a conta já conectada no CLI (usa cota).";
  console.log(values.json ? JSON.stringify({ formatVersion: 1, ok: false, reason: "opt_in_required", detail }) : detail);
  process.exitCode = 2;
} else {
  const stop = new AbortController();
  const cancel = () => stop.abort();
  const timer = setTimeout(cancel, seconds * 1_000);
  // The default action would end the process before the cleanup.
  for (const name of ["SIGINT", "SIGTERM"] as const) process.on(name, cancel);
  try {
    const registration = createEleazar().registry.get("claude");
    if (!registration) throw new Error("Claude ausente do registro.");
    const report = await smokeGoalPlanner({ registration, signal: stop.signal, timeoutMinutes: Math.ceil(seconds / 60), model: values.model,
      endProcesses: async () => (await agentProcesses.close(5_000)).length === 0 && agentProcesses.size === 0 });
    console.log(values.json ? JSON.stringify(report) : `Smoke do planejador: ${report.ok ? "APROVADO" : `NÃO APROVADO (${report.reason})`}\n${JSON.stringify(report, null, 2)}`);
    process.exitCode = report.ok ? 0 : 1;
  } catch {
    // The original error could quote a path.
    console.log(values.json ? JSON.stringify({ formatVersion: 1, ok: false, reason: "error", detail: null }) : "Smoke do planejador: NÃO APROVADO (error)");
    process.exitCode = 1;
  } finally { clearTimeout(timer); }
}
