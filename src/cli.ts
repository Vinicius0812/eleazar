#!/usr/bin/env node

import { resolve } from "node:path";
import { createInterface, type Interface } from "node:readline/promises";
import { parseArgs } from "node:util";

import { builtInProviderIds } from "./adapters/built-in-providers.js";
import { ClaudeAdapter } from "./adapters/claude.js";
import { CodexAdapter } from "./adapters/codex.js";
import { cliConsumption } from "./cli-consumption.js";
import { runConsumptionCommand } from "./consumption-cli.js";
import { createLocalEleazar } from "./create-eleazar.js";
import { runRecorded } from "./core/consumption-recorder.js";
import type { ProviderName } from "./core/contracts.js";
import { escapeTerminal, runCrossReviewCommand, safeResultJson } from "./cross-review-cli.js";
import { createProbeRepository, describeProbe, probeProviders } from "./provider-probe.js";
import { defaultSkillRoots, discoverSkills } from "./adapters/skill-importer.js";
import { SkillCatalog } from "./core/skill-catalog.js";
import { SqliteControlRoomStore } from "./persistence/sqlite-control-room-store.js";

const parsed = parseArgs({
  allowPositionals: true,
  options: {
    cwd: { type: "string", short: "C" },
    "dry-run": { type: "boolean", default: false },
    effort: { type: "string" },
    restricted: { type: "boolean", default: false },
    "send-prompt": { type: "boolean", default: false },
    file: { type: "string", multiple: true },
    json: { type: "boolean", default: false },
    model: { type: "string", short: "m" },
    prompt: { type: "string", short: "p" },
    provider: { type: "string", short: "P", default: "auto" },
    session: { type: "string", short: "s" }
  }
});

const [command = "help", ...positionals] = parsed.positionals;
// Before any provider is loaded: this command only reads and writes the local database.
if (command === "consumption") await consumptionHistory();
if (parsed.values["dry-run"]) {
  console.error("--dry-run só vale em: eleazar consumption migrate --dry-run");
  process.exit(1);
}
const eleazar = await createLocalEleazar(process.cwd(), (message) => console.error(message));
const providerNames = eleazar.registry.ids();
const consumption = cliConsumption(process.cwd());

try {
  switch (command) {
    case "doctor":
      await doctor();
      break;
    case "probe":
      await probe();
      break;
    case "plan":
      await plan();
      break;
    case "run":
      await run();
      break;
    case "cross-review":
      await crossReview();
      break;
    case "skills":
      await skills();
      break;
    case "help":
    case "--help":
    case "-h":
      printHelp();
      break;
    default:
      throw new Error(`Comando desconhecido: ${command}`);
  }
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
}

/** `eleazar consumption`: ends the process here, after the output was written. */
async function consumptionHistory(): Promise<never> {
  const { json, "dry-run": dryRun, provider, restricted, "send-prompt": sendPrompt, ...others } = parsed.values;
  const foreign = provider !== "auto" || restricted || sendPrompt || Object.values(others).some((value) => value !== undefined);
  // The first Ctrl+C stops between two batches. The second one ends the process; SQLite undoes an open batch.
  const controller = new AbortController();
  process.once("SIGINT", () => controller.abort());
  const { exitCode, stdout, stderr } = await runConsumptionCommand({ args: foreign ? [] : positionals, json, dryRun, root: process.cwd(), signal: controller.signal });
  const write = (stream: NodeJS.WriteStream, text: string) => new Promise<void>((done) => { if (text) stream.write(`${text}\n`, () => done()); else done(); });
  await write(process.stdout, stdout);
  await write(process.stderr, stderr);
  process.exit(exitCode);
}

/** `eleazar skills import`: copies the operator's Claude and Codex skills into this folder's Control Room. */
async function skills(): Promise<void> {
  if (positionals[0] !== "import") throw new Error("Uso: eleazar skills import [--json]");
  const store = new SqliteControlRoomStore(resolve(process.cwd(), ".eleazar", "control-room.sqlite"));
  try {
    const catalog = new SkillCatalog(store);
    const result = catalog.importSkills(await discoverSkills(defaultSkillRoots()));
    const summary = { added: result.added.map((skill) => `${skill.name} (${skill.source})`), updated: result.updated.map((skill) => `${skill.name} (${skill.source})`),
      unchanged: result.unchanged, keptLocalEdits: result.keptLocalEdits.map((skill) => skill.name), total: catalog.listSkills().length };
    if (parsed.values.json) { console.log(JSON.stringify(summary, null, 2)); return; }
    console.log(`Skills importadas: ${summary.added.length} novas, ${summary.updated.length} atualizadas, ${summary.unchanged} sem mudanca.`);
    for (const name of summary.added) console.log(`  + ${escapeTerminal(name)}`);
    for (const name of summary.updated) console.log(`  ~ ${escapeTerminal(name)}`);
    for (const name of summary.keptLocalEdits) console.log(`  = ${escapeTerminal(name)} (editada no Eleazar; mantida)`);
  } finally { store.close(); }
}

async function doctor(): Promise<void> {
  const health = await eleazar.health();

  if (parsed.values.json) {
    console.log(JSON.stringify(health, null, 2));
    return;
  }

  console.log("Eleazar doctor\n");
  for (const item of health) {
    const status = item.available && item.authenticated !== false ? "OK" : "ATENCAO";
    console.log(`[${status}] ${item.provider}${item.version ? ` (${item.version})` : ""}`);
    console.log(`  ${item.detail}`);
  }
}

/** `eleazar probe`: ACP connection, login and models of the built-in providers. A prompt needs `--send-prompt`. */
async function probe(): Promise<void> {
  const { model, "send-prompt": sendPrompt, provider } = parsed.values;
  if (positionals.length || parsed.values.prompt !== undefined || parsed.values.session !== undefined || parsed.values.cwd !== undefined) {
    throw new Error("Uso: eleazar probe [--provider <id>] [--send-prompt [--model <id>]] [--json]. O texto e a pasta do teste sao fixos.");
  }
  const single = provider !== undefined && provider !== "auto";
  if (single && !builtInProviderIds.includes(provider)) throw new Error(`Provedor invalido: ${provider}. Use ${builtInProviderIds.join(", ")}.`);
  if (model !== undefined && !(single && sendPrompt)) throw new Error("--model exige --provider e --send-prompt.");
  const controller = new AbortController();
  const interrupt = () => controller.abort();
  process.once("SIGINT", interrupt);
  try {
    const report = await probeProviders(eleazar.registry, {
      providers: single ? [provider] : builtInProviderIds, sendPrompt, signal: controller.signal, ...(model ? { model } : {})
    }, { createWorkspace: () => createProbeRepository(process.cwd()), quotaExhausted: (id) => eleazar.router.quotaExhausted(id) || Boolean(consumption?.refusal?.({ provider: id, projectId: null })),
      ...(consumption ? { consumption } : {}) });
    console.log(parsed.values.json ? JSON.stringify(report, null, 2) : escapeTerminal(describeProbe(report)));
    if (!report.ok) process.exitCode = 1;
  } finally { process.removeListener("SIGINT", interrupt); }
}

async function plan(): Promise<void> {
  const prompt = readPrompt(positionals);
  const preferredProvider = readProvider(parsed.values.provider);
  const decision = await eleazar.router.route({
    prompt,
    ...(preferredProvider ? { preferredProvider } : {})
  });

  if (parsed.values.json) {
    console.log(JSON.stringify(decision, null, 2));
    return;
  }

  console.log(`Tipo de tarefa: ${decision.taskKind}`);
  console.log(`Provedor selecionado: ${decision.selected ?? "nenhum"}\n`);
  for (const candidate of decision.candidates) {
    console.log(`- ${candidate.provider}: ${candidate.score}`);
    for (const reason of candidate.reasons) {
      console.log(`  ${reason}`);
    }
  }
}

async function run(): Promise<void> {
  const prompt = readPrompt(positionals);
  const preferredProvider = readProvider(parsed.values.provider);
  if (preferredProvider === "claude" && parsed.values.session !== undefined) {
    throw new Error("Claude Code opera sem retomada de sessao.");
  }
  const cwd = resolve(parsed.values.cwd ?? process.cwd());
  // The first Ctrl+C cancels the turn, so what it consumed can still be recorded. The second one ends the process.
  const controller = new AbortController();
  const interrupt = () => controller.abort();
  process.once("SIGINT", interrupt);
  const execution = await runRecorded(
    eleazar,
    {
      prompt,
      cwd,
      signal: controller.signal,
      ...(parsed.values.model ? { model: parsed.values.model } : {}),
      ...(parsed.values.effort ? { thoughtLevel: parsed.values.effort } : {}),
      ...(parsed.values.restricted ? { restricted: true as const } : {}),
      ...(parsed.values.session ? { sessionId: parsed.values.session } : {})
    },
    preferredProvider,
    { origin: "cli_run" },
    consumption
  ).finally(() => process.removeListener("SIGINT", interrupt));

  if (parsed.values.json) {
    console.log(JSON.stringify(execution, null, 2));
    return;
  }

  console.log(`Eleazar delegou para ${execution.result.provider}.\n`);
  if (execution.result.status === "success") {
    console.log(execution.result.response);
    if (execution.result.sessionId) {
      console.log(`\nSessao: ${execution.result.sessionId}`);
    }
    return;
  }

  throw new Error(execution.result.error ?? "A execucao falhou sem mensagem de erro.");
}

async function crossReview(): Promise<void> {
  if (parsed.values.provider !== "auto" || parsed.values.session !== undefined || parsed.values.model !== undefined) {
    throw new Error("Revisao cruzada seleciona Codex e Claude em sessoes novas e nao aceita --provider, --session ou --model.");
  }
  let reader: Interface | undefined;
  let closed = false;
  try {
    const result = await runCrossReviewCommand({
      cwd: parsed.values.cwd ?? process.cwd(),
      prompt: parsed.values.prompt ?? positionals.join(" "),
      files: parsed.values.file ?? []
    }, {
      interactive: process.stdin.isTTY === true && process.stderr.isTTY === true,
      write: (text) => process.stderr.write(text),
      async confirm(question) {
        if (!reader) {
          reader = createInterface({ input: process.stdin, output: process.stderr, terminal: false });
          reader.once("close", () => { closed = true; });
        }
        if (closed) return false;
        const controller = new AbortController();
        const abort = () => controller.abort();
        reader.once("close", abort);
        try {
          const answer = await reader.question(`${question} Digite SIM para aprovar: `, { signal: controller.signal });
          return answer.trim() === "SIM";
        } catch {
          return false;
        } finally {
          reader.removeListener("close", abort);
        }
      }
    }, { codex: new CodexAdapter("cross-review"), claude: new ClaudeAdapter(undefined, "cross-review") }, undefined, consumption);
    if (parsed.values.json) console.log(safeResultJson(result));
    else {
      console.log(`Revisao cruzada: ${result.status} (${result.rounds.length} rodada(s) revisada(s)).`);
      for (const round of result.rounds) {
        console.log(`Rodada ${round.round}: ${round.verdict}`);
        for (const finding of round.findings) {
          console.log(`- ${escapeTerminal(finding.path)}:${finding.line} ${escapeTerminal(finding.message)}`);
        }
      }
      if (result.error) console.error(escapeTerminal(result.error));
    }
    if (result.status === "failed") process.exitCode = 1;
  } finally {
    reader?.close();
  }
}

function readPrompt(positionals: readonly string[]): string {
  const prompt = parsed.values.prompt ?? positionals.join(" ").trim();
  if (!prompt) {
    throw new Error("Informe a tarefa com --prompt ou como argumento posicional.");
  }
  return prompt;
}

function readProvider(value: string | undefined): ProviderName | undefined {
  if (!value || value === "auto") {
    return undefined;
  }
  if (providerNames.includes(value)) return value;
  throw new Error(`Provedor invalido: ${value}. Use auto, ${providerNames.join(", ")}.`);
}

function printHelp(): void {
  console.log(`Eleazar - orquestrador local-first de agentes\n
Uso:
  eleazar doctor [--json]
  eleazar probe [--provider ${builtInProviderIds.join("|")}] [--send-prompt [--model <id>]] [--json]
  eleazar plan <tarefa> [--provider auto|${providerNames.join("|")}]
  eleazar run <tarefa> [--provider auto|${providerNames.join("|")}] [--cwd <pasta>]
  eleazar cross-review <tarefa> --cwd <raiz-git> --file <caminho-relativo> [--file <caminho-relativo>] [--json]
  eleazar consumption inspect|reconcile|compare [--json]
  eleazar consumption activate history|budget [--json]   (usa o registro unificado; exige importacao conciliada)
  eleazar consumption deactivate [budget] [--json]   (volta ao legado, ou so desliga os orcamentos unificados)
  eleazar consumption migrate [--dry-run] [--json]   (importa o consumo antigo; feche o Eleazar antes)
  eleazar skills import [--json]   (copia as skills do Claude e do Codex para o Control Room desta pasta)

Opcoes:
  -p, --prompt      Texto da tarefa
  -P, --provider    Provedor preferido (padrao: auto, que escolhe so entre os ativos com autenticacao confirmada).
  -m, --model       Modelo especifico do provedor
      --effort      Nivel de raciocinio anunciado pelo provedor (somente em run)
      --restricted  Modo mais restrito do provedor, sem conceder permissoes (somente em run)
      --send-prompt Autoriza um unico prompt minimo por provedor autenticado (somente em probe; usa cota)
  -s, --session     ID de sessao a retomar
  -C, --cwd         Diretorio de trabalho
      --file        Arquivo rastreado no escopo da revisao cruzada (repetivel)
      --json        Saida JSON

Ambiente:
  ELEAZAR_CONTROL_ROOM_DATA_DIR  Pasta do banco onde run, probe e cross-review registram o consumo e que consumption usa (padrao: .eleazar)
  ELEAZAR_CLI_CONSUMPTION=off    Nao registra o consumo nem aplica orcamentos locais; use em simulacoes e benchmarks
`);
}
