import type { RoutingEstimateFigure, RoutingEstimateOption, RoutingEvidence } from "./routing-intelligence-types.js";

/** Below this there is no range to speak of, even if the operator compares with less. */
export const minEstimateSamples = 3;

/** Pure: only what comparable executions measured, or nothing. */
export function estimateFigure(values: readonly number[], minSamples: number): RoutingEstimateFigure {
  const needed = Math.max(minSamples, minEstimateSamples);
  const samples = values.length;
  if (samples < needed) return { samples, needed, range: null };
  const sorted = [...values].sort((left, right) => left - right);
  const at = (share: number) => {
    const position = (samples - 1) * share;
    const [below, above] = [sorted[Math.floor(position)]!, sorted[Math.ceil(position)]!];
    return Math.round(below + (above - below) * (position - Math.floor(position)));
  };
  const [low, typical, high] = [at(0.1), at(0.5), at(0.9)];
  const spread = (high - low) / Math.max(1, typical);
  return { samples, needed, range: { low, typical, high, confidence: samples >= 20 && spread <= 1 ? "high" : samples >= 8 && spread <= 2 ? "medium" : "low" } };
}

/** Failures are left out: one that stops early would look cheap and fast. */
export function estimateOption(option: Pick<RoutingEstimateOption, "provider" | "model" | "reasons">, evidence: readonly RoutingEvidence[], minSamples: number): RoutingEstimateOption {
  const own = evidence.filter(({ provider, model, status }) => status === "completed" && provider === option.provider && model === option.model);
  return { ...option, tokens: estimateFigure(own.flatMap(({ tokens }) => tokens ?? []), minSamples),
    duration: estimateFigure(own.flatMap(({ durationMs }) => durationMs ?? []), minSamples) };
}
