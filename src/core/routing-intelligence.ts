import { quotaWarningPenalty, quotaWarningPercent } from "./router.js";
import {
  defaultRoutingSettings, feedbackValues, maxRoutingEvidenceIds, routingCriteria, routingStrategies,
  type RoutingCriterion, type RoutingEvidence, type RoutingIndicator, type RoutingParticipant, type RoutingSettings,
  type RoutingSettingsView, type RoutingStore, type RoutingStrategy, type RoutingWeights
} from "./routing-intelligence-types.js";

/** What each strategy multiplies in the configured weights, before they are normalized. */
const strategyFactors: Record<RoutingStrategy, Partial<RoutingWeights>> = {
  balanced: {}, manual: {}, economy: { usage: 3 }, performance: { success: 1.5, quality: 2 }, speed: { duration: 3 }
};
const neutral = 0.5;

const integerBetween = (value: unknown, min: number, max: number): value is number =>
  typeof value === "number" && Number.isInteger(value) && value >= min && value <= max;
function exactObject(value: unknown, keys: readonly string[]): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value) || Object.keys(value).length !== keys.length ||
    keys.some((key) => !Object.hasOwn(value, key))) throw new Error("Configuração de roteamento inválida.");
  return value as Record<string, unknown>;
}

export function parseRoutingSettings(input: unknown): RoutingSettings {
  const { strategy, weights, minSamples, periodDays } = exactObject(input, ["strategy", "weights", "minSamples", "periodDays"]);
  const known = routingStrategies.find((item) => item === strategy);
  if (!known) throw new Error("Estratégia de roteamento inválida.");
  const values = exactObject(weights, routingCriteria);
  if (!routingCriteria.every((criterion) => integerBetween(values[criterion], 0, 100)) || routingCriteria.every((criterion) => values[criterion] === 0)) {
    throw new Error("Informe pesos inteiros entre 0 e 100, com ao menos um acima de zero.");
  }
  if (!integerBetween(minSamples, 1, 50)) throw new Error("A amostra mínima deve ser um número inteiro entre 1 e 50.");
  if (!integerBetween(periodDays, 1, 365)) throw new Error("O período deve ser um número inteiro de dias entre 1 e 365.");
  return { strategy: known, weights: byCriterion((criterion) => values[criterion] as number), minSamples, periodDays };
}

/** The choice of a scope is atomic: a project never mixes its weights with the global strategy. */
export function routingSettings(store: Pick<RoutingStore, "getRoutingSettings">, projectId: string | null): RoutingSettingsView {
  const global = store.getRoutingSettings(null);
  const project = projectId === null ? null : store.getRoutingSettings(projectId);
  return { global, project, effective: project ?? global ?? defaultRoutingSettings, source: project ? "project" : global ? "global" : "default" };
}

export interface RoutingEntry {
  provider: string;
  model: string;
  affinity: number;
  /** Newest first. */
  evidence: readonly RoutingEvidence[];
  exclusion: { status: "insufficient" | "ineligible"; note: string } | null;
  capacity: {
    /** Current real signal, null when nothing limits the provider. */
    quotaPercent: number | null;
    dailyTokenBudget: number | null;
    todayTokens: number;
    /** Executions already running or waiting for a slot of this provider. */
    reserved: number;
    limit: number;
  };
}

/** Pure and deterministic: the same entries and settings always give the same order. */
export function rankRouting(settings: RoutingSettings, entries: readonly RoutingEntry[]): { weights: RoutingWeights; participants: RoutingParticipant[] } {
  const rows = entries.map((entry) => ({ entry, ...measure(entry) }));
  const compared = rows.filter(({ entry }) => !entry.exclusion);
  const factors = strategyFactors[settings.strategy];
  // A criterion without data for anyone says nothing, so the others take over its weight.
  const raw = byCriterion((criterion) => compared.some(({ facts }) => facts[criterion].value !== null) ? settings.weights[criterion] * (factors[criterion] ?? 1) : 0);
  const total = routingCriteria.reduce((sum, criterion) => sum + raw[criterion], 0);
  const best = (criterion: RoutingCriterion) => Math.min(...compared.flatMap(({ facts }) => facts[criterion].value ?? []));
  const lowest = { usage: best("usage"), duration: best("duration") };

  const participants = rows.map(({ entry, facts, quotaPercent }): RoutingParticipant => {
    const points = byCriterion((criterion) => {
      const { value, samples } = facts[criterion];
      if (value === null) return neutral;
      if (criterion === "usage" || criterion === "duration") return (lowest[criterion] + 1) / (value + 1);
      // One lucky execution is not a perfect record: small samples stay close to the middle.
      return criterion === "availability" ? value : (value * samples + 1) / (samples + 2);
    });
    const penalty = quotaPercent !== null && quotaPercent >= quotaWarningPercent;
    const competes = !entry.exclusion && total > 0;
    const score = routingCriteria.reduce((sum, criterion) => sum + raw[criterion] * points[criterion], 0) / total * 100 - (penalty ? quotaWarningPenalty : 0);
    return {
      provider: entry.provider, model: entry.model, status: entry.exclusion?.status ?? "compared",
      note: entry.exclusion?.note ?? (penalty ? `Cota prevista em ${Math.round(quotaPercent ?? 0)}%: -${quotaWarningPenalty} pontos.` : null),
      score: competes ? round(score) : null, affinity: entry.affinity, samples: entry.evidence.length,
      indicators: byCriterion((criterion): RoutingIndicator => ({ ...facts[criterion], score: entry.exclusion ? null : round(points[criterion] * 100) })),
      quotaPercent: quotaPercent === null ? null : round(quotaPercent),
      executionIds: entry.evidence.slice(0, maxRoutingEvidenceIds).map(({ executionId }) => executionId)
    };
  }).sort((left, right) => Number(right.status === "compared") - Number(left.status === "compared") ||
    (right.score ?? 0) - (left.score ?? 0) || right.affinity - left.affinity || right.samples - left.samples ||
    compareText(left.provider, right.provider) || compareText(left.model, right.model));
  return { weights: byCriterion((criterion) => total ? round(raw[criterion] / total * 100) : 0), participants };
}

function measure({ evidence, capacity }: RoutingEntry): { facts: Record<RoutingCriterion, { value: number | null; samples: number }>; quotaPercent: number | null } {
  const completed = evidence.filter(({ status }) => status === "completed");
  const ratings = evidence.flatMap(({ rating }) => rating ? [feedbackValues[rating]] : []);
  // A failure that stops early would look cheap and fast, so only completed executions are measured.
  const tokens = completed.flatMap((item) => item.tokens ?? []);
  const durations = completed.flatMap((item) => item.durationMs ?? []);
  const { quotaPercent, dailyTokenBudget, todayTokens, reserved, limit } = capacity;
  // The reservations and this execution will also spend the budget, although none has reported yet.
  const projected = dailyTokenBudget ? (todayTokens + (reserved + 1) * (median(tokens) ?? 0)) / dailyTokenBudget * 100 : null;
  const quota = quotaPercent === null && projected === null ? null : Math.max(quotaPercent ?? 0, projected ?? 0);
  const free = Math.max(0, 1 - reserved / limit);
  return {
    quotaPercent: quota,
    facts: {
      success: { value: evidence.length ? completed.length / evidence.length : null, samples: evidence.length },
      quality: { value: ratings.length ? ratings.reduce((sum, value) => sum + value, 0) / ratings.length : null, samples: ratings.length },
      usage: { value: median(tokens), samples: tokens.length },
      duration: { value: median(durations), samples: durations.length },
      availability: { value: Math.min(free, Math.max(0, 1 - (quota ?? 0) / 100)), samples: 1 }
    }
  };
}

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
