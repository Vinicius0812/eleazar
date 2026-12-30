import type { TaskKind } from "./contracts.js";
import { quotaWarningPenalty, quotaWarningPercent } from "./router.js";
import {
  defaultRoutingSettings, feedbackValues, legacyRoutingCriteria, maxRoutingEvidenceIds, routingCriteria, routingStrategies,
  type RoutingCostUnit, type RoutingCriterion, type RoutingEvidence, type RoutingIgnoredCriterion, type RoutingIndicator, type RoutingParticipant,
  type RoutingSettings, type RoutingSettingsSource, type RoutingSettingsView, type RoutingStore, type RoutingStrategy, type RoutingWeights
} from "./routing-intelligence-types.js";

/** What each strategy multiplies in the configured weights, before they are normalized. */
const strategyFactors: Record<RoutingStrategy, Partial<RoutingWeights>> = {
  balanced: {}, custom: {}, manual: {}, economy: { usage: 3, cost: 3 }, performance: { success: 1.5, quality: 2, rework: 2 },
  speed: { duration: 3 }, quota: { availability: 4, reset: 4 }
};
const neutral = 0.5;
/** Waiting this long or more for the quota is the worst case. */
const longestReset = 7 * 86_400_000;

const integerBetween = (value: unknown, min: number, max: number): value is number =>
  typeof value === "number" && Number.isInteger(value) && value >= min && value <= max;
function exactObject(value: unknown, keys: readonly string[]): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value) || Object.keys(value).length !== keys.length ||
    keys.some((key) => !Object.hasOwn(value, key))) throw new Error("Configuração de roteamento inválida.");
  return value as Record<string, unknown>;
}

/** Accepts all the weights or exactly the ones of version 1, whose newer criteria keep out of the score. */
export function parseRoutingSettings(input: unknown): RoutingSettings {
  const { strategy, weights, minSamples, periodDays } = exactObject(input, ["strategy", "weights", "minSamples", "periodDays"]);
  const known = routingStrategies.find((item) => item === strategy);
  if (!known) throw new Error("Estratégia de roteamento inválida.");
  const legacy = weights !== null && typeof weights === "object" && Object.keys(weights).length === legacyRoutingCriteria.length;
  const values: Record<string, unknown> = { ...(legacy ? byCriterion(() => 0) : {}), ...exactObject(weights, legacy ? legacyRoutingCriteria : routingCriteria) };
  if (!routingCriteria.every((criterion) => integerBetween(values[criterion], 0, 100)) || routingCriteria.every((criterion) => values[criterion] === 0)) {
    throw new Error("Informe pesos inteiros entre 0 e 100, com ao menos um acima de zero.");
  }
  if (!integerBetween(minSamples, 1, 50)) throw new Error("A amostra mínima deve ser um número inteiro entre 1 e 50.");
  if (!integerBetween(periodDays, 1, 365)) throw new Error("O período deve ser um número inteiro de dias entre 1 e 365.");
  return { strategy: known, weights: byCriterion((criterion) => values[criterion] as number), minSamples, periodDays };
}

/** A setting saved by version 1 keeps weighing only what the operator chose then. */
function complete(settings: RoutingSettings | null): RoutingSettings | null {
  return settings && { ...settings, weights: byCriterion((criterion) => settings.weights[criterion] ?? 0) };
}

/** The choice of a scope is atomic: a project or a purpose never mixes its weights with the strategy of another scope. */
export function routingSettings(store: Pick<RoutingStore, "getRoutingSettings">, projectId: string | null, kind: TaskKind | null = null): RoutingSettingsView {
  const read = (project: string | null, purpose: TaskKind | null) => complete(store.getRoutingSettings(project, purpose));
  const global = read(null, null);
  const project = projectId === null ? null : read(projectId, null);
  const purpose = kind === null || kind === "unknown" ? null : { kind, global: read(null, kind), project: projectId === null ? null : read(projectId, kind) };
  const choices: Array<[RoutingSettingsSource, RoutingSettings | null]> = [
    ["project_kind", purpose?.project ?? null], ["project", project], ["global_kind", purpose?.global ?? null], ["global", global]
  ];
  const [source, effective] = choices.find(([, settings]) => settings !== null) ?? ["default" as const, null];
  return { global, project, ...(purpose ? { purpose } : {}), effective: effective ?? defaultRoutingSettings, source };
}

/** `blockAt`: tokens from which nothing new is sent. What is left up to `limit` is the reserve of the operator. */
export interface RoutingBudget { used: number; limit: number; blockAt: number; resetMs: number | null }

function budgetsOf({ dailyTokenBudget, todayTokens, budgetResetMs = null, budgets = [] }: RoutingCapacity): RoutingBudget[] {
  return [...(dailyTokenBudget ? [{ used: todayTokens, limit: dailyTokenBudget, blockAt: dailyTokenBudget, resetMs: budgetResetMs }] : []), ...budgets];
}

/** Whether the executions already in progress are expected to take all that is left before a block. Without a known median, never. */
export function budgetReserved(capacity: RoutingCapacity, evidence: readonly RoutingEvidence[]): boolean {
  const typical = median(evidence.flatMap(({ status, tokens }) => status === "completed" && tokens !== null ? [tokens] : []));
  return capacity.reserved > 0 && typical !== null && budgetsOf(capacity).some(({ used, blockAt }) => used + capacity.reserved * typical >= blockAt);
}

/** What limits a provider now. Null or absent always means unknown. New quota readings and estimates enter here. */
export interface RoutingCapacity {
  /** Current real signal, null when there is none. */
  quotaPercent: number | null;
  /** Until the quota above renews. */
  quotaResetMs?: number | null;
  dailyTokenBudget: number | null;
  /** Until the daily budget renews. */
  budgetResetMs?: number | null;
  todayTokens: number;
  /** Other local budgets that apply to the call: global, provider, project or automation, in any period. */
  budgets?: readonly RoutingBudget[];
  /** Executions already running or waiting for a slot of this provider. */
  reserved: number;
  limit: number;
}
export interface RoutingEntry {
  provider: string;
  model: string;
  /** Router score, only used to break ties: it already has the quota penalty. */
  affinity: number;
  /** What the provider declares for the purpose, from 0 to 100. */
  declaredAffinity?: number | null;
  /** Newest first. */
  evidence: readonly RoutingEvidence[];
  exclusion: { status: "insufficient" | "ineligible"; note: string } | null;
  capacity: RoutingCapacity;
}

/** Pure and deterministic: the same entries and settings always give the same order. */
export function rankRouting(settings: RoutingSettings, entries: readonly RoutingEntry[]): { weights: RoutingWeights; ignored: RoutingIgnoredCriterion[]; participants: RoutingParticipant[] } {
  // Amounts of different currencies or billings cannot be compared, so with more than one kind nobody has a cost.
  const units = new Map(entries.filter(({ exclusion }) => !exclusion).flatMap(({ evidence }) => evidence)
    .flatMap(({ status, cost }) => status === "completed" && cost ? [[unitKey(cost), { currency: cost.currency, billing: cost.billing }] as const] : []));
  const unit = units.size === 1 ? [...units.values()][0]! : null;
  const rows = entries.map((entry) => ({ entry, ...measure(entry, unit) }));
  const compared = rows.filter(({ entry }) => !entry.exclusion);
  const factors = strategyFactors[settings.strategy];
  const hasData = (criterion: RoutingCriterion) => compared.some(({ facts }) => facts[criterion].value !== null);
  // A criterion without data for anyone says nothing, so the others take over its weight.
  const raw = byCriterion((criterion) => hasData(criterion) ? settings.weights[criterion] * (factors[criterion] ?? 1) : 0);
  const total = routingCriteria.reduce((sum, criterion) => sum + raw[criterion], 0);
  const best = (criterion: RoutingCriterion) => Math.min(...compared.flatMap(({ facts }) => facts[criterion].value ?? []));
  const lowest = { usage: best("usage"), duration: best("duration"), cost: best("cost") };
  const someQuota = compared.some(({ quotaPercent }) => quotaPercent !== null);

  const participants = rows.map(({ entry, facts, quotaPercent }): RoutingParticipant => {
    const points = byCriterion((criterion) => {
      const { value, samples } = facts[criterion];
      if (value === null) return neutral;
      switch (criterion) {
        case "usage": case "duration": return Math.min(1, (lowest[criterion] + 1) / (value + 1));
        // Amounts are often below one, so nothing is added to them.
        case "cost": return value === 0 ? 1 : Math.min(1, lowest.cost / value);
        // An unknown quota is not a free one: beside a known quota it is worth the neutral half.
        case "availability": return quotaPercent === null && someQuota ? value * neutral : value;
        // Waiting only matters as far as the quota was used.
        case "reset": return 1 - Math.min(1, (quotaPercent ?? 0) / 100) * Math.min(1, value / longestReset);
        case "affinity": return Math.min(1, Math.max(0, value / 100));
        // One lucky execution is not a perfect record: small samples stay close to the middle.
        case "rework": return ((1 - value) * samples + 1) / (samples + 2);
        default: return (value * samples + 1) / (samples + 2);
      }
    });
    const penalty = quotaPercent !== null && quotaPercent >= quotaWarningPercent;
    const competes = !entry.exclusion && total > 0;
    const score = routingCriteria.reduce((sum, criterion) => sum + raw[criterion] * points[criterion], 0) / total * 100 - (penalty ? quotaWarningPenalty : 0);
    return {
      provider: entry.provider, model: entry.model, status: entry.exclusion?.status ?? "compared",
      note: entry.exclusion?.note ?? (penalty ? `Cota prevista em ${Math.round(quotaPercent ?? 0)}%: -${quotaWarningPenalty} pontos.` : null),
      score: competes ? round(score) : null, affinity: entry.affinity, samples: entry.evidence.length,
      indicators: byCriterion((criterion): RoutingIndicator => ({ ...facts[criterion], score: entry.exclusion ? null : round(points[criterion] * 100),
        contribution: competes ? round(raw[criterion] * points[criterion] / total * 100) : null,
        ...(criterion === "cost" && unit && facts.cost.value !== null ? { unit } : {}) })),
      quotaPercent: quotaPercent === null ? null : round(quotaPercent),
      executionIds: entry.evidence.slice(0, maxRoutingEvidenceIds).map(({ executionId }) => executionId)
    };
  }).sort((left, right) => Number(right.status === "compared") - Number(left.status === "compared") ||
    (right.score ?? 0) - (left.score ?? 0) || right.affinity - left.affinity || right.samples - left.samples ||
    compareText(left.provider, right.provider) || compareText(left.model, right.model));
  const ignored = compared.length ? routingCriteria.filter((criterion) => settings.weights[criterion] > 0 && !hasData(criterion))
    .map((criterion): RoutingIgnoredCriterion => ({ criterion, reason: criterion === "cost" && units.size > 1 ? "mixed_costs" : "no_data" })) : [];
  return { weights: byCriterion((criterion) => total ? round(raw[criterion] / total * 100) : 0), ignored, participants };
}

type Fact = { value: number | null; samples: number };
function measure({ evidence, capacity, declaredAffinity = null }: RoutingEntry, unit: RoutingCostUnit | null): { facts: Record<RoutingCriterion, Fact>; quotaPercent: number | null } {
  const completed = evidence.filter(({ status }) => status === "completed");
  const ratings = evidence.flatMap(({ rating }) => rating ? [feedbackValues[rating]] : []);
  // A failure that stops early would look cheap and fast, so only completed executions are measured.
  const tokens = completed.flatMap((item) => item.tokens ?? []);
  const durations = completed.flatMap((item) => item.durationMs ?? []);
  const costs = completed.flatMap(({ cost }) => cost && unit && unitKey(cost) === unitKey(unit) ? [cost.amount] : []);
  const reworked = evidence.flatMap(({ repeated = null, rating }) => rating === "rework" ? [true] : repeated === null ? [] : [repeated]);
  const { quotaPercent, reserved, limit } = capacity;
  // The reservations and this execution will also spend the budget, although none has reported yet. Without a known
  // median, this is only what was already spent: a minimum.
  const tightest = budgetsOf(capacity).map((budget) => ({ percent: (budget.used + (reserved + 1) * (median(tokens) ?? 0)) / budget.limit * 100, resetMs: budget.resetMs }))
    .reduce<{ percent: number; resetMs: number | null } | null>((worst, item) => !worst || item.percent > worst.percent ? item : worst, null);
  const projected = tightest?.percent ?? null;
  const quota = quotaPercent === null && projected === null ? null : Math.max(quotaPercent ?? 0, projected ?? 0);
  const byBudget = projected !== null && (quotaPercent === null || projected > quotaPercent);
  const reset = quota === null ? null : (byBudget ? tightest?.resetMs : capacity.quotaResetMs) ?? null;
  const free = Math.max(0, 1 - reserved / limit);
  const single = (value: number | null): Fact => ({ value, samples: value === null ? 0 : 1 });
  return {
    quotaPercent: quota,
    facts: {
      success: { value: evidence.length ? completed.length / evidence.length : null, samples: evidence.length },
      quality: { value: ratings.length ? ratings.reduce((sum, value) => sum + value, 0) / ratings.length : null, samples: ratings.length },
      usage: { value: median(tokens), samples: tokens.length },
      duration: { value: median(durations), samples: durations.length },
      availability: { value: quota === null ? free : Math.min(free, Math.max(0, 1 - quota / 100)), samples: 1 },
      cost: { value: median(costs), samples: costs.length },
      reset: single(reset),
      affinity: single(declaredAffinity),
      rework: { value: reworked.length ? reworked.filter(Boolean).length / reworked.length : null, samples: reworked.length }
    }
  };
}

const unitKey = ({ currency, billing }: RoutingCostUnit) => `${billing}:${currency}`;
function median(values: readonly number[]): number | null {
  if (!values.length) return null;
  const sorted = [...values].sort((left, right) => left - right);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[middle]! : (sorted[middle - 1]! + sorted[middle]!) / 2;
}
function byCriterion<T>(value: (criterion: RoutingCriterion) => T): Record<RoutingCriterion, T> {
  return Object.fromEntries(routingCriteria.map((criterion) => [criterion, value(criterion)])) as Record<RoutingCriterion, T>;
}
const round = (value: number) => Math.round(value * 100) / 100;
/** Not `localeCompare`: the order must not depend on the language of the computer. */
const compareText = (left: string, right: string) => left < right ? -1 : left > right ? 1 : 0;
