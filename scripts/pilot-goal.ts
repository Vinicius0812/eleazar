/**
 * Supervised pilot of a goal of two steps on Windows, with the real Claude through ACP and the assembly of the host.
 *
 *   npm run pilot:goal -- --send-prompt [--timeout-seconds 300] [--json]
 *
 * It sends at most two prompts, to an announced Haiku, with the session the CLI already has. Without --send-prompt nothing is
 * started. It does not release goals to run alone.
 */
import { parseArgs } from "node:util";

import { agentProcesses } from "../src/adapters/process-tree.js";
import { createEleazar } from "../src/create-eleazar.js";
import { runGoalPilot } from "./goal-pilot.js";

const { values } = parseArgs({ options: { "send-prompt": { type: "boolean" }, "timeout-seconds": { type: "string" }, json: { type: "boolean" } } });
const seconds = Number(values["timeout-seconds"] ?? 300);
if (!Number.isInteger(seconds) || seconds < 60 || seconds > 600) throw new Error("--timeout-seconds deve ser um inteiro entre 60 e 600.");

const refuse = (reason: string, detail: string) => {
  console.log(values.json ? JSON.stringify({ formatVersion: 1, ok: false, reason, detail }) : detail);
  process.exitCode = 2;
};
if (values["send-prompt"] !== true) {
  refuse("opt_in_required", "Nada foi iniciado. Acrescente --send-prompt para enviar até dois prompts ao Claude Haiku com a conta já conectada no CLI (usa cota), e acompanhe até o fim.");
} else if (process.platform !== "win32") {
  refuse("windows_only", "Nada foi iniciado. Este piloto só vale no Windows.");
} else {
  const stop = new AbortController();
  const cancel = () => stop.abort();
  const timer = setTimeout(cancel, seconds * 1_000);
  // The default action would end the process before the cleanup.
  for (const name of ["SIGINT", "SIGTERM"] as const) process.on(name, cancel);
  try {
    const registration = createEleazar().registry.get("claude");
    if (!registration) throw new Error("Claude ausente do registro.");
    const report = await runGoalPilot({ registration, signal: stop.signal, timeoutMinutes: Math.ceil(seconds / 60),
      endProcesses: async () => (await agentProcesses.close(5_000)).length === 0 && agentProcesses.size === 0 });
    console.log(values.json ? JSON.stringify(report) : `Piloto da meta: ${report.ok ? "APROVADO" : `NÃO APROVADO (${report.reason})`}\n${JSON.stringify(report, null, 2)}`);
    process.exitCode = report.ok ? 0 : 1;
  } catch {
    // The original error could quote a path.
    console.log(values.json ? JSON.stringify({ formatVersion: 1, ok: false, reason: "error", detail: null }) : "Piloto da meta: NÃO APROVADO (error)");
    process.exitCode = 1;
  } finally { clearTimeout(timer); }
}
