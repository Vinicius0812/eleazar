import type { QuotaWindow } from "./automations.js";
import type { Billing } from "./consumption-insights-types.js";
import type { TaskKind } from "./contracts.js";
import type { ExecutionStatus } from "./control-room.js";

/** JSON contracts of the routing intelligence, shared with the browser. No Node imports here. */

/** Changes whenever the same evidence could produce another choice. Stored with every decision. */
export const routingAlgorithmVersion = 3;

export const routingStrategies = ["balanced", "economy", "performance", "speed", "quota", "custom", "manual"] as const;
/**
 * "performance" is the maximum quality and "quota" preserves the allowances. "custom": only the weights, typed by the
 * operator. "manual": the history is only shown; Automatico keeps its affinity order.
 */
export type RoutingStrategy = (typeof routingStrategies)[number];

/** The criteria of version 1. Settings and decisions saved then only have these. */
export const legacyRoutingCriteria = ["success", "quality", "usage", "duration", "availability"] as const;
export const routingCriteria = [...legacyRoutingCriteria, "cost", "reset", "affinity", "rework"] as const;
export type RoutingCriterion = (typeof routingCriteria)[number];
export type RoutingWeights = Record<RoutingCriterion, number>;

export interface RoutingSettings {
  strategy: RoutingStrategy;
  /** Integers from 0 to 100, before the strategy factors. */
  weights: RoutingWeights;
  /** Comparable executions a provider and model need before they compete. */
  minSamples: number;
  periodDays: number;
}
export const defaultRoutingSettings: RoutingSettings = {
  strategy: "balanced", minSamples: 3, periodDays: 90,
  weights: { success: 25, quality: 15, usage: 10, duration: 10, availability: 10, cost: 10, reset: 5, affinity: 5, rework: 10 }
};
/** From the most specific to the least: project_kind, project, global_kind, global, default. */
export type RoutingSettingsSource = "default" | "global" | "project" | "global_kind" | "project_kind";
export interface RoutingSettingsView {
  global: RoutingSettings | null;
  /** Null when the project inherits, or when no project was asked for. */
  project: RoutingSettings | null;
  /** Choices for one purpose. Only present when a purpose was asked for. */
  purpose?: { kind: TaskKind; global: RoutingSettings | null; project: RoutingSettings | null };
  effective: RoutingSettings;
  source: RoutingSettingsSource;
}

export const feedbackRatings = ["excellent", "good", "regular", "poor", "rework"] as const;
export type FeedbackRating = (typeof feedbackRatings)[number];
export const feedbackValues: Record<FeedbackRating, number> = { excellent: 1, good: 0.75, regular: 0.5, poor: 0.25, rework: 0 };
export interface ExecutionFeedback { rating: FeedbackRating; updatedAt: string }

/** One finished execution of the same purpose, project and Area. Null means the figure was not recorded. */
export interface RoutingEvidence {
  executionId: string;
  provider: string;
  model: string;
  status: "completed" | "failed";
  /** Null also when the operator had to answer a permission: the wait is not the provider's. */
  durationMs: number | null;
  tokens: number | null;
  rating: FeedbackRating | null;
  /** By the price in force when it started. Null or absent without a price or with only part of the cost known. */
  cost?: RoutingCost | null;
  /** The same task was executed again later. Null or absent when it is unknown. */
  repeated?: boolean | null;
}
export interface RoutingCostUnit { currency: string; billing: Billing }
export interface RoutingCost extends RoutingCostUnit { amount: number }
export interface RoutingScope { projectId: string; areaId: string | null; kind: TaskKind }

export interface RoutingIndicator {
  /**
   * Success, quality, availability and rework from 0 to 1, affinity from 0 to 100, tokens, milliseconds (duration and
   * time until the reset) or an amount in `unit`. Null when there is no data, never zero.
   */
  value: number | null;
  samples: number;
  /** From 0 to 100. Without data it is the neutral 50; null when the participant did not compete. */
  score: number | null;
  /** Points of the final score that came from this criterion, before the quota penalty. Absent in version 1. */
  contribution?: number | null;
  /** Only in the cost. */
  unit?: RoutingCostUnit;
}
export interface RoutingParticipant {
  provider: string;
  model: string;
  status: "compared" | "insufficient" | "ineligible";
  /** Why it did not compete, or the quota penalty applied. */
  note: string | null;
  score: number | null;
  /** Router score of the provider, used to break ties. */
  affinity: number;
  samples: number;
  indicators: Record<RoutingCriterion, RoutingIndicator>;
  /** Real quota or the daily budget projected with the reservations, whichever is tighter. */
  quotaPercent: number | null;
  /** Newest first, at most `maxRoutingEvidenceIds`. */
  executionIds: string[];
}
export const maxRoutingEvidenceIds = 50;

/** A criterion with weight that nobody could be compared by. "mixed_costs": different currencies or billings are never converted. */
export interface RoutingIgnoredCriterion { criterion: RoutingCriterion; reason: "no_data" | "mixed_costs" }

/** One provider the router looked at, with or without history. */
export interface RoutingCandidate {
  provider: string;
  affinity: number;
  /** Why it could not be chosen. Null when it was available. */
  blocked: string | null;
  /** Null when the quota is unknown. */
  usedPercent: number | null;
  /** Running and waiting executions against the simultaneous limit. */
  reserved: number;
  limit: number;
}
export interface RoutingTarget { provider: string; model: string | null }
/** When the provider was replaced: before reserving the task, in the queue, or already reserved. Always before the prompt. */
export type RoutingFallbackStage = "selection" | "queue" | "start";
export interface RoutingFallback {
  at: string;
  stage: RoutingFallbackStage;
  from: RoutingTarget;
  /** Null when no alternative could take over. */
  to: RoutingTarget | null;
  /** Why `from` left. */
  reason: string;
  /** Why `to` was chosen, or why there was none. */
  choice: string;
  skipped: Array<{ provider: string; reason: string }>;
}

/** Everything needed to audit one choice, even after the settings or the history change. */
export interface RoutingRecord {
  /** Absent in choices recorded before the automatic fallback. */
  candidates?: RoutingCandidate[];
  /** In order. A provider never comes back. `selected` is who the task was reserved for; the last `to` is who ran it. */
  fallbacks?: RoutingFallback[];
  version: number;
  mode: "history" | "fallback" | "manual";
  kind: TaskKind;
  settings: RoutingSettings;
  /** "simulated": weights typed in the simulator, which are never saved. */
  source: RoutingSettingsSource | "simulated";
  /** Percentages after the strategy, with criteria nobody has data for removed. */
  weights: RoutingWeights;
  /** Criteria whose weight went to the others. Absent in version 1. */
  ignored?: RoutingIgnoredCriterion[];
  since: string;
  selected: { provider: string; model: string | null } | null;
  reason: string;
  /** Best first. */
  participants: RoutingParticipant[];
}
/** One figure of the estimate. Without enough comparable executions `range` is null, never a guess. */
export interface RoutingEstimateFigure {
  samples: number;
  needed: number;
  /** From the 10th to the 90th percentile, with the median. */
  range: { low: number; typical: number; high: number; confidence: "low" | "medium" | "high" } | null;
}
export interface RoutingEstimateOption {
  provider: string;
  /** Null when the provider uses a default model Eleazar does not know. */
  model: string | null;
  reasons: string[];
  tokens: RoutingEstimateFigure;
  /** Milliseconds. */
  duration: RoutingEstimateFigure;
}
export interface RoutingQuotaView {
  provider: string;
  /** Null when it is unknown. */
  usedPercent: number | null;
  source: "account" | "budget" | null;
  resetAt: string | null;
  windows: QuotaWindow[];
  /** Why Automatico passes over it now. */
  blocked: string | null;
}
/** What is known before a run. It is computed for the preview and never stored with a decision. */
export interface RoutingEstimate {
  /** Why nothing would start now. Null when there is a recommendation. */
  suspended: string | null;
  recommended: RoutingEstimateOption | null;
  alternative: RoutingEstimateOption | null;
  quotas: RoutingQuotaView[];
}
export interface RoutingPreview extends RoutingRecord { estimate: RoutingEstimate }

/** What the simulator supposes about one provider. Null keeps what the host already knows. */
export interface RoutingAssumption {
  provider: string;
  unavailable: boolean;
  /** Replaces the account quota. The local budgets still apply, and the tightest limit counts. */
  quota: { usedPercent: number; resetMinutes: number | null } | null;
  /** Executions running or waiting. */
  reserved: number | null;
}
export interface RoutingSimulationInput {
  /** Hypothetical task, only used to recognize its purpose. Empty keeps the purpose that was asked for. */
  prompt: string;
  /** Null keeps the settings in force. */
  settings: RoutingSettings | null;
  /** At most one for each provider. */
  providers: RoutingAssumption[];
}
export interface RoutingSimulationPlace {
  /** From 1, among those with a score. */
  position: number | null;
  score: number | null;
  status: RoutingParticipant["status"];
  note: string | null;
}
export interface RoutingSimulationRow {
  provider: string;
  model: string;
  /** Null when it has no execution in the period of that side. */
  before: RoutingSimulationPlace | null;
  after: RoutingSimulationPlace | null;
  /** Points each criterion added or removed, the largest change first. Empty unless both sides have a score. */
  changes: Array<{ criterion: RoutingCriterion; points: number }>;
}
/** Both sides use the same instant and presume login and announced models, because no provider is asked. */
export interface RoutingSimulation {
  kind: TaskKind;
  baseline: RoutingPreview;
  simulated: RoutingPreview;
  /** In the simulated order. */
  comparison: RoutingSimulationRow[];
}

export interface RoutingDecision {
  id: string;
  executionId: string;
  taskId: string;
  taskTitle: string;
  projectId: string;
  areaId: string | null;
  createdAt: string;
  executionStatus: ExecutionStatus | null;
  feedback: ExecutionFeedback | null;
  record: RoutingRecord;
}
export interface RoutingDecisionFilter { projectId?: string; areaId?: string; kind?: TaskKind; limit: number }
export const maxRoutingDecisions = 200;

export interface RoutingStore {
  /** As it was saved: version 1 has no weight for the newer criteria. Use `routingSettings` to read the complete one. */
  getRoutingSettings(projectId: string | null, kind?: TaskKind | null): RoutingSettings | null;
  /** Null removes the choice of the scope. */
  saveRoutingSettings(projectId: string | null, settings: RoutingSettings | null, kind?: TaskKind | null): void;
  /** Newest first. The Area is exact: null only matches executions without one. */
  listRoutingEvidence(scope: RoutingScope & { since: string }): RoutingEvidence[];
  /** Tokens reported by executions that ended since the given time, by provider. */
  tokensFinishedSince(since: string): Map<string, number>;
  listRoutingDecisions(filter: RoutingDecisionFilter): RoutingDecision[];
  getExecutionFeedback(executionId: string): ExecutionFeedback | null;
  saveExecutionFeedback(executionId: string, feedback: ExecutionFeedback | null): void;
}
