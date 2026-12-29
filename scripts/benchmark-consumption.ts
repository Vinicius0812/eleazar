import { existsSync } from "node:fs";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

import { runProcess } from "../src/adapters/process-runner.js";
import { agentProcesses } from "../src/adapters/process-tree.js";
import { createProbeRepository } from "../src/provider-probe.js";
import { benchmarkPaths, benchmarkRegistration, runBenchmark, type BenchmarkPath, type BenchmarkVariant } from "./consumption-paths.js";

/**
 * Manual benchmark of the tokens one "OK" costs through the official CLI, the ACP adapter and a real Eleazar task.
 * Without --send-prompt nothing is started. The output has only numbers, codes, the model id and the CLI version.
 */
const { values } = parseArgs({ options: {
  "send-prompt": { type: "boolean" }, provider: { type: "string", default: "codex" }, model: { type: "string" },
  path: { type: "string", multiple: true }, variant: { type: "string", default: "current" },
  "allow-unverified-quota": { type: "boolean" }, json: { type: "boolean" }
} });

const { provider, model, variant } = values;
const paths = values.path ?? [...benchmarkPaths];
const problem = !["codex", "claude", "antigravity"].includes(provider) ? "--provider deve ser codex, claude ou antigravity."
  : !paths.every((item) => (benchmarkPaths as readonly string[]).includes(item)) ? "--path deve ser cli, acp ou eleazar."
  : variant !== "current" && variant !== "lean" ? "--variant deve ser current ou lean."
  : variant === "lean" && provider !== "codex" ? "A variante lean existe somente para o Codex."
  : !model || !/^[a-z0-9][\w.:\[\]\/-]{0,127}$/i.test(model) ? "Informe em --model o id exato anunciado pelo provedor."
  : null;

if (problem || !values["send-prompt"]) {
  const reason = problem ? "invalid_arguments" : "opt_in_required";
  const detail = problem ?? `Nada foi iniciado. Acrescente --send-prompt para enviar até ${new Set(paths).size} prompt(s), um por caminho (usa cota).`;
  console.log(values.json ? JSON.stringify({ schemaVersion: 1, ok: false, reason, detail }) : detail);
  process.exitCode = 2;
} else {
  await benchmark(model!);
}

async function benchmark(chosen: string): Promise<void> {
  const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
  const stateFolder = await realpath(await mkdtemp(join(await realpath(tmpdir()), "eleazar-benchmark-")));
  const abort = new AbortController();
  const onSignal = () => abort.abort();
  process.on("SIGINT", onSignal);
  // Shared code may log error texts with paths or CLI output; this command only prints its own report.
  console.warn = console.error = () => {};
  let report: Awaited<ReturnType<typeof runBenchmark>> | null = null;
  try {
    report = await runBenchmark({ provider, model: chosen, paths: paths as BenchmarkPath[], variant: variant as BenchmarkVariant,
      allowUnverifiedQuota: values["allow-unverified-quota"] === true, signal: abort.signal
    }, { registration: benchmarkRegistration(provider, variant as BenchmarkVariant), runner: runProcess, createWorkspace: () => createProbeRepository(root), stateFolder });
  } catch { /* reported below as a code: the message may carry paths */ }
  const alive = await agentProcesses.close(5_000).catch(() => [0]);
  await rm(stateFolder, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 }).catch(() => {});
  process.off("SIGINT", onSignal);
  const clean = alive.length === 0 && !existsSync(stateFolder);
  const output = report ? { ...report, ok: report.ok && clean, reason: report.reason ?? (clean ? null : "cleanup_failed") }
    : { schemaVersion: 1, ok: false, reason: "error" };
  if (values.json) console.log(JSON.stringify(output));
  else if (report) {
    console.log(`Benchmark de consumo: ${output.ok ? "concluído" : `incompleto (${output.reason})`}. ${provider} ${report.cliVersion ?? "?"}, ${chosen}, variante ${variant}, ${report.turnsStarted} turno(s).`);
    console.table(report.paths.map(({ path, status, reason, promptChars, durationMs, tokens }) => ({
      caminho: path, estado: reason ?? status, contexto: tokens?.context ?? null, semCache: tokens?.uncachedInput ?? null, cacheLido: tokens?.cacheRead ?? null,
      saida: tokens?.output ?? null, total: tokens?.total ?? null, caracteresPrompt: promptChars, ms: durationMs })));
    console.log(`Diferença de contexto: ACP - CLI = ${report.contextDelta.acpMinusCli ?? "?"}; Eleazar - ACP = ${report.contextDelta.eleazarMinusAcp ?? "?"}`);
  } else console.log("Benchmark de consumo: falha local inesperada (error).");
  process.exitCode = output.ok ? 0 : 1;
}
