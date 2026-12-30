import type { BudgetPeriod, BudgetScope, BudgetSettings, BudgetStatus, ConsumptionStage, ConsumptionView } from "./consumption-budget.js";
import type { CenterDimension } from "./consumption-center-types.js";

/** JSON contracts of costs, efficiency and budget outlook, shared with the browser. No Node imports here. */

/** "subscription": the amount is only an equivalence, nothing is charged per token. The operator says which one applies. */
export const billings = ["api", "subscription", "credits"] as const;
export type Billing = (typeof billings)[number];
export const priceChannels = ["agent", "api"] as const;
export type PriceChannel = (typeof priceChannels)[number];

/** Per million tokens. Reasoning has no rate of its own, because the confirmed providers already count it in the output. */
export interface PriceRates {
  input: number;
  output: number;
  /** Null: the operator informed no rate. Tokens reported for it stay out of the cost, which becomes a minimum. */
  cacheRead: number | null;
  cacheWrite: number | null;
}
export interface PriceInput {
  provider: string;
  model: string;
  channel: PriceChannel;
  billing: Billing;
  /** ISO 4217 code. Amounts of different currencies are never converted nor added. */
  currency: string;
  /** Null ends the price: from then on there is none. */
  rates: PriceRates | null;
  /** ISO time. Null means now. */
  effectiveFrom: string | null;
}
/** Versions are only added. Each call uses the one in force when it started. */
export interface PriceVersion extends PriceInput { id: number; effectiveFrom: string; recordedAt: string }

/** An amount really paid, typed by the operator. It is never split among projects or tasks. */
export interface ChargeInput { provider: string; billing: Billing; amount: number; currency: string; /** Local day, YYYY-MM-DD. */ chargedOn: string }
export interface Charge extends ChargeInput { id: number; recordedAt: string }

/**
 * Why a call has no estimated cost. "no_breakdown": input or output not reported. "composition": it is not confirmed
 * whether the fields of this provider overlap, so pricing them could count the cache or the reasoning twice.
 */
export const missingCosts = ["no_model", "undated", "no_price", "no_breakdown", "composition"] as const;
export type MissingCost = (typeof missingCosts)[number];
export interface CostAmount {
  billing: Billing;
  currency: string;
  amount: number;
  calls: number;
  /** Calls with a part left without a price or a count. While there are any, the amount is only a minimum. */
  partial: number;
}
export interface CostFigures {
  /** Calls that may have consumed: `priced` plus every one in `missing`. */
  calls: number;
  priced: number;
  missing: Record<MissingCost, number>;
  amounts: CostAmount[];
}
export interface CostGrouping {
  by: CenterDimension;
  items: Array<{ key: string; label: string | null; costs: CostFigures }>;
  count: number;
  rest: CostFigures | null;
}

/** Every indicator carries its base. A null value means there was nothing to measure, never zero. */
export interface ConsumptionEfficiency {
  /** Tasks with calls in the period, by their state today. */
  tasks: { total: number; completed: number };
  /** Only completed tasks whose calls in the period all have a total. */
  tokensPerCompletedTask: { value: number | null; tasks: number };
  /** Only completed tasks whose calls all have a complete cost in the same currency and billing. */
  costPerCompletedTask: Array<{ billing: Billing; currency: string; value: number; tasks: number }>;
  /** completed / (completed + failed). The others are shown, not judged. */
  success: { rate: number | null; completed: number; failed: number; cancelled: number; interrupted: number };
  /** Completed calls with a known duration. */
  duration: { averageMs: number | null; measured: number; completed: number };
  /** More than one execution of the same task in the period, which includes asked follow-ups. */
  rework: { tasks: number; repeated: number; extraExecutions: number; extraTokens: number | null; extraWithoutTotal: number };
  /** Cache read / (input + cache read + cache written), only where the input is known to be outside the cache. */
  cache: { rate: number | null; read: number; base: number; calls: number };
  /** Failed calls. `share` is over the tokens with a known total. */
  waste: { calls: number; tokens: number | null; withoutTotal: number; share: number | null; costs: CostFigures };
}

export const projectionMinimum = { calls: 5, slots: 3 } as const;
export type BudgetProjection =
  /** `slots`: distinct hours of a daily budget, distinct days of the others. */
  | { state: "insufficient"; calls: number; slots: number }
  | { state: "reached" }
  /** Average pace since the start of the period. `reachesAt` is null when the budget renews first. */
  | { state: "estimate"; calls: number; slots: number; tokensPerDay: number; reachesAt: string | null; /** Some calls have no total. */ minimum: boolean };
export interface BudgetOutlook extends BudgetStatus { label: string | null; projection: BudgetProjection }

export const budgetEventKinds = ["warning", "critical", "blocked", "refused"] as const;
export type BudgetEventKind = (typeof budgetEventKinds)[number];
/** First time a budget was seen in a state during one period. "refused": a call was refused because of it. */
export interface BudgetEvent {
  id: number;
  kind: BudgetEventKind;
  scope: BudgetScope;
  target: string | null;
  period: BudgetPeriod;
  source: BudgetStatus["source"];
  limit: number;
  /** Percentage configured at that moment. */
  threshold: number;
  used: number;
  withoutTotal: number;
  /** False when the budgets were only a preview. */
  enforced: boolean;
  since: string;
  at: string;
}
export const maxBudgetEvents = 100;

/** One measured call as the budgets count it. */
export interface BudgetActivity { provider: string | null; projectId: string | null; automationId: string | null; at: string }

export interface HighProject { key: string; label: string | null; tokens: number; /** 0 to 100. */ share: number; calls: number; withoutTotal: number; budgeted: boolean }
export type Recommendation =
  | { code: "budget_blocked" | "budget_near" | "budget_projection" | "unpriced"; count: number }
  | { code: "project_without_budget"; key: string; label: string | null; percent: number }
  | { code: "failures" | "missing_totals" | "rework"; count: number; base: number };

export interface ConsumptionInsights {
  costs: { total: CostFigures; providers: CostGrouping; projects: CostGrouping; tasks: CostGrouping };
  /** Models used in the period without a price in force, the most used first. */
  unpriced: { items: Array<{ provider: string; model: string; channel: PriceChannel; calls: number }>; count: number };
  prices: PriceVersion[];
  /** Real charges dated inside the period. Only the provider filter applies. */
  charges: { items: Charge[]; totals: Array<{ billing: Billing; currency: string; amount: number }> };
  efficiency: ConsumptionEfficiency;
  /** Every local budget: they follow neither the filters nor the period of the page. */
  budgets: Pick<BudgetSettings, "alerts" | "blockPercent"> & { stage: ConsumptionStage; items: BudgetOutlook[]; events: Array<BudgetEvent & { label: string | null }> };
  highProjects: HighProject[];
  /** Suggestions only. Nothing here changes a budget, a price, the router or a call. */
  recommendations: Recommendation[];
}

export interface ConsumptionPlan { prices: PriceVersion[]; charges: Charge[]; view: ConsumptionView; activity: BudgetActivity[]; events: BudgetEvent[] }
export interface ConsumptionPlanStore {
  /** Only reads. */
  consumptionPlan(now?: Date): ConsumptionPlan;
  saveConsumptionPrice(price: PriceInput, now?: Date): PriceVersion;
  saveConsumptionCharge(charge: ChargeInput, now?: Date): Charge;
  /** False when there is no such charge. */
  removeConsumptionCharge(id: number): boolean;
}
