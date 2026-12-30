/**
 * One provider per run, through the same ACP adapter, policy and consumption record of Eleazar, in an empty disposable
 * repository and database. Without --send-prompt no prompt is sent. It never signs in, and it uses only the session the CLI
 * already has. The reply, the output of the CLI and the paths never reach the report.
 */
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { parseArgs } from "node:util";

import { builtInProviderIds } from "../src/adapters/built-in-providers.js";
import { agentProcesses } from "../src/adapters/process-tree.js";
import { consumptionTokens, type ConsumptionRecord, type ConsumptionTokens } from "../src/core/consumption.js";
import { createEleazar } from "../src/create-eleazar.js";
import { SqliteControlRoomStore } from "../src/persistence/sqlite-control-room-store.js";
import { createProbeRepository, probeProviders, type ProviderProbe } from "../src/provider-probe.js";
import { compareUsage, type UsageComparison } from "./usage-comparison.js";

const { values } = parseArgs({ options: { provider: { type: "string", multiple: true }, "send-prompt": { type: "boolean" }, model: { type: "string" }, "timeout-seconds": { type: "string" }, json: { type: "boolean" } } });
const [provider, ...others] = values.provider ?? [];
if (!provider || others.length || !builtInProviderIds.includes(provider)) throw new Error(`Escolha um único provedor por execução: --provider ${builtInProviderIds.join(" | ")}.`);
const sendPrompt = values["send-prompt"] === true;
if (values.model && !sendPrompt) throw new Error("--model só vale com --send-prompt.");
const timeoutSeconds = Number(values["timeout-seconds"] ?? 180);
if (!Number.isInteger(timeoutSeconds) || timeoutSeconds < 30 || timeoutSeconds > 300) throw new Error("--timeout-seconds deve ser um inteiro entre 30 e 300.");

const report = { formatVersion: 1, ok: false, reason: null as string | null, action: null as string | null, provider, mode: sendPrompt ? "one_prompt" : "no_prompt", promptsSent: 0,
  cliVersion: null as string | null, authenticated: null as boolean | null, economicalModels: [] as string[], communication: null as ProviderProbe["communication"],
  consumption: null as { comparison: UsageComparison; records: number; informed: ConsumptionTokens; recorded: ConsumptionTokens | null; state: ConsumptionRecord["state"] | null } | null,
  processesEnded: null as boolean | null, folderRemoved: null as boolean | null };

const stop = new AbortController();
const cancel = () => stop.abort();
process.on("SIGINT", cancel);
// Covers the whole run; the prompt also has the shorter limits of the probe.
const timer = setTimeout(cancel, timeoutSeconds * 1_000);
// Not in the temporary folder: agy was seen editing there without asking.
const root = realpathSync(mkdtempSync(join(process.env.LOCALAPPDATA ?? homedir(), "eleazar-validacao-")));
try {
  const store = new SqliteControlRoomStore(join(root, "smoke.sqlite"));
  try {
    // No preferences, custom providers or data of the everyday Eleazar are read.
    const { registry } = createEleazar();
    const { providers: [probe], promptsSent } = await probeProviders(registry, { providers: [provider], sendPrompt, signal: stop.signal, ...(values.model ? { model: values.model } : {}) },
      { createWorkspace: () => createProbeRepository(root), consumption: store.consumption });
    if (!probe) throw new Error("sem resultado");
    Object.assign(report, { promptsSent, cliVersion: probe.cliVersion, authenticated: probe.authenticated, communication: probe.communication, reason: probe.reason, action: probe.action,
      economicalModels: probe.models.filter(({ economical }) => economical).map(({ id }) => id) });
    const records = store.consumption.list();
    if (probe.communication) {
      const comparison = compareUsage(probe.communication.usage, records);
      report.consumption = { comparison, records: records.length, informed: consumptionTokens(probe.communication.usage), recorded: records[0]?.tokens ?? null, state: records[0]?.state ?? null };
      if (!report.reason && comparison === "differs") report.reason = "consumption_differs";
      if (!report.reason && !probe.communication.replyMatched) report.reason = "unexpected_reply";
      if (!report.reason && (!probe.communication.processEnded || !probe.communication.workspaceRemoved)) report.reason = "cleanup_failed";
    } else if (records.length) report.reason = "consumption_without_prompt";
    if (!report.reason && probe.status !== (sendPrompt ? "passed" : "ready")) report.reason = probe.status;
  } finally { store.close(); }
} catch { report.reason ??= "error"; }
finally {
  clearTimeout(timer);
  process.off("SIGINT", cancel);
  // Only the processes this run started.
  report.processesEnded = (await agentProcesses.close()).length === 0;
  try { rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 }); report.folderRemoved = true; } catch { report.folderRemoved = false; }
}
if (!report.reason && !(report.processesEnded && report.folderRemoved)) report.reason = "cleanup_failed";
report.ok = report.reason === null;
console.log(values.json ? JSON.stringify(report) : `${report.ok ? "Aprovado" : `Não aprovado: ${report.reason}`}\n${JSON.stringify(report, null, 2)}`);
process.exitCode = report.ok ? 0 : 1;
