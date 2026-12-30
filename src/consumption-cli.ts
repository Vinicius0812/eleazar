import { basename, join, resolve } from "node:path";

import { builtInProviderIds } from "./adapters/built-in-providers.js";
import { acquireHostLock, type HostLock } from "./control-room/host-lock.js";
import { consumptionStages, type ConsumptionStage } from "./core/consumption-budget.js";
import type { ConsumptionFigures, ConsumptionReconciliation, ReconciledGroup } from "./core/consumption-history.js";
import type { ReadingFigures } from "./core/consumption-reading.js";
import {
  activateConsumption, compareSnapshot, deactivateConsumption, importConsumptionHistory, openCurrentDatabase, planSnapshot, readConsumptionDatabase, reconcileSnapshot, safeFailure,
  type ConsumptionImportResult, type StageChange
} from "./persistence/consumption-history.js";
import { createControlRoomBackup } from "./persistence/control-room-backup.js";

export interface ConsumptionCommandInput {
  /** Words after `consumption`. */
  args: readonly string[];
  json: boolean;
  dryRun: boolean;
  root: string;
  env?: NodeJS.ProcessEnv;
  signal?: AbortSignal;
}
export interface ConsumptionCommandOutput { exitCode: number; stdout: string; stderr: string }

const usage = "Uso: eleazar consumption inspect | migrate [--dry-run] | reconcile | compare | activate history|budget | deactivate [budget] [--json]";
const commands = ["inspect", "migrate", "reconcile", "compare", "activate", "deactivate"];
/** Every reading of consumption, the original records behind it and the stage from which it uses the registry. */
export const consumptionReadings = [
  { reading: "history", legacy: ["executions", "coordinations", "coordination_runs"], unifiedFrom: "history" },
  { reading: "provider_cards", legacy: ["executions"], unifiedFrom: "history" },
  { reading: "provider_quota_and_blocks", legacy: ["executions"], unifiedFrom: "budget" },
  { reading: "routing_tokens_today", legacy: ["executions"], unifiedFrom: "budget" },
  { reading: "routing_evidence", legacy: ["executions"], unifiedFrom: null },
  { reading: "execution_details", legacy: ["executions", "automation_runs", "conversation_messages", "coordination_runs"], unifiedFrom: null },
  { reading: "account_quota_and_credits", legacy: ["provider_account"], unifiedFrom: null }
] as const satisfies ReadonlyArray<{ reading: string; legacy: readonly string[]; unifiedFrom: ConsumptionStage | null }>;
class CommandError extends Error { constructor(readonly code: string, message: string) { super(message); } }

/**
 * `eleazar consumption`: imports the history into the consumption registry, compares both readings and chooses which one
 * the product uses. It follows
 * `ELEAZAR_CONTROL_ROOM_DATA_DIR`, never migrates the schema and never calls a provider. The output has only numbers
 * and codes: projects, models and custom providers are numbered.
 */
export async function runConsumptionCommand({ args, json, dryRun, root, env = process.env, signal }: ConsumptionCommandInput): Promise<ConsumptionCommandOutput> {
  const [name = "", target] = args;
  // Only a known word is repeated back: anything else is what the operator typed.
  const command = commands.includes(name) ? name : null;
  const targeted = command === "activate" ? args.length === 2 && (target === "history" || target === "budget")
    : command === "deactivate" ? args.length === 1 || (args.length === 2 && target === "budget") : args.length === 1;
  const directory = resolve(root, env.ELEAZAR_CONTROL_ROOM_DATA_DIR || ".eleazar");
  const path = join(directory, "control-room.sqlite");
  try {
    if (!command || !targeted || (dryRun && command !== "migrate")) throw new CommandError("invalid_usage", usage);
    const { ok, body, text } = command === "inspect" ? inspect(path) : command === "reconcile" ? reconcile(path) : command === "compare" ? compare(path)
      : command === "activate" ? changeStage(directory, path, () => activateConsumption(path, target === "budget" ? "budget" : "history", builtInProviderIds))
      : command === "deactivate" ? changeStage(directory, path, () => deactivateConsumption(path, target === "budget" ? "history" : "legacy"))
      : dryRun ? preview(path) : await migrate(directory, path, signal);
    return { exitCode: ok ? 0 : 1, stdout: json ? JSON.stringify({ formatVersion: 1, command, ok, ...body }, null, 2) : text, stderr: "" };
  } catch (error) {
    const { code, message } = error instanceof CommandError ? error : safeFailure(error);
    return json ? { exitCode: 1, stdout: JSON.stringify({ formatVersion: 1, command, ok: false, code, message }, null, 2), stderr: "" } : { exitCode: 1, stdout: "", stderr: `${message} [${code}]` };
  }
}

interface Report { ok: boolean; body: Record<string, unknown>; text: string }

function inspect(path: string): Report {
  const snapshot = readConsumptionDatabase(path);
  const plan = planSnapshot(snapshot);
  const covered = (coverage: string) => snapshot.stored.filter((item) => item.coverage === coverage).length;
  const registry = { calls: snapshot.stored.length, reported: covered("reported"), unavailable: covered("unavailable"), pending: covered("pending"), notStarted: covered("not_started") };
  const history = { calls: snapshot.history.length, mirrors: snapshot.mirrors, unreadableUsage: snapshot.unreadableUsage };
  const pending = { insert: plan.insert, complete: plan.complete };
  return { ok: true, body: { code: plan.changes.length ? "import_pending" : "up_to_date", stage: snapshot.stage, sources:snapshot.sources, history, registry, pending, conflicts: plan.conflicts.size }, text: [
    "Consumo: inspeção (nada foi alterado)",
    `Leituras em uso: ${stageText[snapshot.stage]}`,
    `Origens: ${snapshot.sources.executions} execuções, ${snapshot.sources.automationRuns} disparos de automação, ${snapshot.sources.answers} respostas, ${snapshot.sources.plannings} planejamentos, ${snapshot.sources.coordinationRuns} rodadas`,
    `Histórico: ${history.calls} chamadas, ${history.mirrors} espelhos, ${history.unreadableUsage} usos ilegíveis`,
    `Registro: ${registry.calls} chamadas (${registry.reported} com uso, ${registry.unavailable} sem uso informado, ${registry.pending} em aberto, ${registry.notStarted} não iniciadas)`,
    `A importar: ${pending.insert} novas, ${pending.complete} a completar. Conflitos: ${plan.conflicts.size}`
  ].join("\n") };
}

function preview(path: string): Report {
  const plan = planSnapshot(readConsumptionDatabase(path));
  return { ok: true, body: { code: "dry_run", dryRun: true, insert: plan.insert, complete: plan.complete, unchanged: plan.unchanged, conflicts: plan.conflicts.size, insertByOrigin: plan.insertByOrigin }, text: [
    "Consumo: simulação da importação (nada foi alterado)",
    `Novas: ${plan.insert}. A completar: ${plan.complete}. Já registradas: ${plan.unchanged}. Conflitos: ${plan.conflicts.size}`,
    ...Object.entries(plan.insertByOrigin).sort(([a], [b]) => a < b ? -1 : 1).map(([origin, total]) => `  ${origin}: ${total}`)
  ].join("\n") };
}

async function migrate(directory: string, path: string, signal: AbortSignal | undefined): Promise<Report> {
  // The lock creates the folder and its own file, so a missing or incompatible database is refused before it.
  openCurrentDatabase(path, true).close();
  const lock = lockData(directory);
  let result: ConsumptionImportResult;
  try {
    result = await importConsumptionHistory(path, { ...(signal ? { signal } : {}), backup: async () => {
      try { return basename((await createControlRoomBackup(path, join(directory, "backups"))).path); }
      catch { throw new CommandError("backup_failed", "O backup falhou, então nada foi importado. Confira o espaço em disco e os anexos locais."); }
    } });
  } finally { lock.release(); }
  const { status, ...figures } = result;
  const ok = status === "completed" || status === "unchanged";
  const outcome = { completed: "importação concluída", unchanged: "nada a importar", interrupted: "importação interrompida; execute de novo para continuar", incomplete: "importação incompleta; execute de novo" }[status];
  return { ok, body: { code: status, dryRun: false, ...figures }, text: [
    `Consumo: ${outcome}`,
    `Novas: ${result.inserted}. Completadas: ${result.completed}. Já registradas: ${result.unchanged}. Restantes: ${result.remaining}. Lotes: ${result.batches}`,
    result.backup ? `Backup: ${result.backup}, na pasta backups dos dados` : "Backup: não foi necessário"
  ].join("\n") };
}

/** The host closes and rewrites records while it recovers, and two imports would only wait for each other. */
function lockData(directory: string): HostLock {
  try { return acquireHostLock(directory); }
  catch { throw new CommandError("data_in_use", "Os dados estão em uso ou bloqueados. Feche o Eleazar e qualquer outra importação antes de continuar. Nada foi alterado."); }
}

function reconcile(path: string): Report {
  const report = reconcileSnapshot(readConsumptionDatabase(path), builtInProviderIds);
  const { ok, ...body } = report;
  return { ok, body: { code: ok ? "reconciled" : "not_reconciled", ...body }, text: describeReconciliation(report) };
}

const stageText: Record<ConsumptionStage, string> = {
  legacy: "legado (registros originais em todas as telas)", history: "histórico e cartões pelo registro unificado; orçamentos legados",
  budget: "histórico, cartões, orçamentos, alertas e bloqueios pelo registro unificado"
};

/** What each reading shows now and what it would show from the registry. */
function compare(path: string): Report {
  const snapshot = readConsumptionDatabase(path);
  const stage = consumptionStages.indexOf(snapshot.stage);
  const readings = consumptionReadings.map((item) => ({ ...item,
    current: item.unifiedFrom !== null && stage >= consumptionStages.indexOf(item.unifiedFrom) ? "consumption_records" : "legacy" }));
  const comparison = compareSnapshot(snapshot, builtInProviderIds);
  const { ok } = reconcileSnapshot(snapshot, builtInProviderIds);
  const figures = ({ calls, tokens, withoutTotal }: ReadingFigures) => `${calls} chamadas, ${tokens ?? "sem"} tokens, ${withoutTotal} sem total`;
  return { ok: true, body: { code: "compared", stage: snapshot.stage, reconciled: ok, readings, ...comparison }, text: [
    "Consumo: comparação das leituras (nada foi alterado)",
    `Leituras em uso: ${stageText[snapshot.stage]}. Conciliação: ${ok ? "ok" : "pendente; veja reconcile"}`,
    "Fontes", ...readings.map((item) => `  ${item.reading}: ${item.current}; antes ${item.legacy.join(", ")}; unificada ${item.unifiedFrom === null ? "não se aplica" : `a partir de ${item.unifiedFrom}`}`),
    "Histórico por período", ...comparison.history.map((item) => `  ${item.period}: antes ${figures(item.old)}; unificado ${figures(item.new)}; origens novas ${figures(item.added)}`),
    "Tokens dos orçamentos por provedor", ...comparison.budget.map((item) => `  ${item.period} ${item.provider}: antes ${item.old}; unificado ${item.new}`)
  ].join("\n") };
}

function changeStage(directory: string, path: string, change: () => StageChange): Report {
  // The lock creates the folder and its own file, so a missing or incompatible database is refused before it.
  openCurrentDatabase(path, true).close();
  const lock = lockData(directory);
  let result: StageChange;
  try { result = change(); } finally { lock.release(); }
  return { ok: true, body: { code: result.changed ? "stage_changed" : "unchanged", ...result }, text: [
    result.changed ? "Consumo: estágio alterado" : "Consumo: nada a alterar", `Leituras em uso: ${stageText[result.stage]}`,
    ...(result.changed && result.stage === "budget" ? ["A partir de agora os orçamentos incluem chat, grupos, sugestões e CLI, e bloqueiam novos envios no percentual configurado."] : []),
    ...(result.changed && result.from === null ? ["A configuração anterior estava ilegível e foi substituída pela padrão."] : [])
  ].join("\n") };
}

export function describeReconciliation(report: ConsumptionReconciliation): string {
  const figures = ({ calls, withoutTotal, tokens }: ConsumptionFigures) => `${calls} chamadas, ${tokens.total ?? "sem"} tokens, ${withoutTotal} sem total`;
  const line = (name: string, group: ReconciledGroup) => `  ${name}: antes ${figures(group.old)}; agora ${figures(group.new)}; explicada ${group.explained.calls}/${group.explained.total}; ` +
    `sem explicação ${group.unexplained.calls}/${group.unexplained.total}; ausentes ${group.missing}; divergentes ${group.divergent}`;
  return [
    `Consumo: ${report.ok ? "leituras conciliadas" : "leituras NÃO conciliadas"}`,
    `A importar: ${report.pending.insert} novas, ${report.pending.complete} a completar. Ausentes: ${report.missing}. Divergentes: ${report.divergent}`,
    "As diferenças aparecem como chamadas/tokens.",
    line("total", report.totals),
    "Por provedor e mês de início (UTC)", ...report.byProviderPeriod.map((group) => line(`${group.provider} ${group.period}`, group)),
    "Por modelo", ...report.byModel.map((group) => line(`${group.provider} ${group.model}`, group)),
    "Por projeto", ...report.byProject.map((group) => line(group.project ?? "unknown", group)),
    "Orçamento por provedor e mês de fim (UTC)",
    ...report.budget.map((group) => `  ${group.provider} ${group.period}: antes ${group.old}; agora ${group.new}; explicada ${group.explained}; sem explicação ${group.unexplained}`),
    "Diferenças explicadas", ...Object.entries(report.differences).filter(([, { calls }]) => calls).map(([code, { calls, total }]) => `  ${code}: ${calls}/${total}`),
    `Espelhos reunidos: ${report.mirrors}. Início e fim em dias diferentes: ${report.dates.differentDay}; em meses diferentes: ${report.dates.differentMonth}; sem data: ${report.dates.withoutDate}`
  ].join("\n");
}
