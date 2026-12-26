import type { TaskKind } from "./contracts.js";
import type { ExecutionStatus } from "./control-room.js";

/** JSON contracts of the routing intelligence, shared with the browser. No Node imports here. */

/** Changes whenever the same evidence could produce another choice. Stored with every decision. */
export const routingAlgorithmVersion = 1;

export const routingStrategies = ["balanced", "economy", "performance", "speed", "manual"] as const;
/** "manual": the history is only shown; Automatico keeps its affinity order. */
export type RoutingStrategy = (typeof routingStrategies)[number];

export const routingCriteria = ["success", "quality", "usage", "duration", "availability"] as const;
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
  strategy: "balanced", weights: { success: 30, quality: 25, usage: 20, duration: 15, availability: 10 }, minSamples: 3, periodDays: 90
};
export type RoutingSettingsSource = "default" | "global" | "project";
export interface RoutingSettingsView {
  global: RoutingSettings | null;
  /** Null when the project inherits, or when no project was asked for. */
  project: RoutingSettings | null;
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
}
export interface RoutingScope { projectId: string; areaId: string | null; kind: TaskKind }

export interface RoutingIndicator {
  /** Success, quality and availability from 0 to 1, tokens or milliseconds. Null when there is no data. */
  value: number | null;
  samples: number;
  /** From 0 to 100. Without data it is the neutral 50; null when the participant did not compete. */
  score: number | null;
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

/** Everything needed to audit one choice, even after the settings or the history change. */
export interface RoutingRecord {
  version: number;
  mode: "history" | "fallback" | "manual";
  kind: TaskKind;
  settings: RoutingSettings;
  source: RoutingSettingsSource;
  /** Percentages after the strategy, with criteria nobody has data for removed. */
  weights: RoutingWeights;
  since: string;
  selected: { provider: string; model: string | null } | null;
  reason: string;
  /** Best first. */
  participants: RoutingParticipant[];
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
  getRoutingSettings(projectId: string | null): RoutingSettings | null;
  /** Null removes the choice of the scope. */
  saveRoutingSettings(projectId: string | null, settings: RoutingSettings | null): void;
  /** Newest first. The Area is exact: null only matches executions without one. */
  listRoutingEvidence(scope: RoutingScope & { since: string }): RoutingEvidence[];
  /** Tokens reported by executions that ended since the given time, by provider. */
  tokensFinishedSince(since: string): Map<string, number>;
  listRoutingDecisions(filter: RoutingDecisionFilter): RoutingDecision[];
  getExecutionFeedback(executionId: string): ExecutionFeedback | null;
  saveExecutionFeedback(executionId: string, feedback: ExecutionFeedback | null): void;
}
