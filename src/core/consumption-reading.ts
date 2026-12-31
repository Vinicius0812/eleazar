import { budgetPeriodBounds, budgetPeriods, type BudgetPeriod } from "./consumption-budget.js";
import { consumptionTokenFields, hasTokens, type ConsumptionOrigin, type ConsumptionRecord } from "./consumption.js";
import { labels, type BudgetReading } from "./consumption-history.js";
import type { TokenUsage } from "./contracts.js";
import { usagePeriodStart, type UsageEntry } from "./usage-history.js";
import { usagePeriods, type UsagePeriod, type UsageRole } from "./usage-history-types.js";

/** The unified registry in the shape of the usage history, and the comparison of both readings. Pure: it opens no store. */

export const consumptionRoles: Readonly<Record<ConsumptionOrigin, UsageRole>> = {
  task: "task", automation: "automation", coordination_write: "write", coordination_text: "text", coordination_planning: "planning", coordination_review: "review",
  coordination_consolidation: "consolidation", chat: "chat", chat_coordinator: "chat", group_chat: "group_chat", editor_suggestion: "suggestion", commit_suggestion: "suggestion",
  cli_run: "cli", cli_probe: "cli", cross_review: "cli",
  // Not "planning": that role belongs to the coordinations, which the original records also list.
  goal_planning: "suggestion", goal_step: "suggestion"
};
/** What the original records never listed. */
const added: ReadonlySet<UsageRole> = new Set(["chat", "group_chat", "suggestion", "cli"]);

/** Title and page are filled later, only for what is shown. A field that was not reported stays absent, never zero. */
export function consumptionEntry(item: ConsumptionRecord): UsageEntry {
  const usage: TokenUsage = {};
  for (const field of consumptionTokenFields) {
    const value = item.tokens[field];
    if (value !== null) usage[field] = value;
  }
  return { id: item.id, role: consumptionRoles[item.origin], state: item.state, at: item.at ?? "", startedAt: item.startedAt, finishedAt: item.finishedAt, durationMs: item.durationMs,
    provider: item.provider, model: item.model, projectId: item.projectId, areaId: item.areaId, title: null, usage: hasTokens(item.tokens) ? usage : null, coverage: item.coverage,
    source: { kind: "none" } };
}

export interface ReadingFigures { calls: number; withoutTotal: number; tokens: number | null }
export interface ReadingComparison {
  /** By the start of the call, like the usage history. */
  history: Array<{ period: UsagePeriod; old: ReadingFigures; new: ReadingFigures; /** Part of `new` the old reading never had. */ added: ReadingFigures }>;
  /** By the end of the call, or its start when the end is unknown, like the budgets. */
  budget: Array<{ period: BudgetPeriod; provider: string; old: number; new: number }>;
}

function figures(items: readonly UsageEntry[]): ReadingFigures {
  const totals = items.flatMap(({ usage }) => usage?.total ?? []);
  return { calls: items.length, withoutTotal: items.filter(({ usage, coverage }) => usage?.total === undefined && coverage !== "not_started").length,
    tokens: totals.length ? totals.reduce((sum, value) => sum + value, 0) : null };
}

/** What each screen shows today and what it would show from the registry. Only numbers and codes. */
export function compareReadings({ entries, budget, stored }: { entries: readonly UsageEntry[]; budget: readonly BudgetReading[]; stored: readonly ConsumptionRecord[] },
  knownProviders: readonly string[], now: Date): ReadingComparison {
  const unified = stored.map(consumptionEntry);
  const provider = labels([...stored, ...budget].map((item) => item.provider), "custom", knownProviders);
  return {
    history: usagePeriods.map((period) => {
      const since = usagePeriodStart(period, now);
      const inside = (item: UsageEntry) => since === null || item.at >= since;
      const current = unified.filter(inside);
      return { period, old: figures(entries.filter(inside)), new: figures(current), added: figures(current.filter(({ role }) => added.has(role))) };
    }),
    budget: budgetPeriods.flatMap((period) => {
      const { since } = budgetPeriodBounds(period, now);
      const groups = new Map<string, { old: number; new: number }>();
      const add = (name: string, side: "old" | "new", value: number) => {
        const group = groups.get(name) ?? { old: 0, new: 0 };
        groups.set(name, group);
        group[side] += value;
      };
      for (const item of budget) if (item.finishedAt >= since && typeof item.total === "number") add(provider(item.provider), "old", item.total);
      for (const item of stored) {
        if (item.provider !== null && item.tokens.total !== null && (item.finishedAt ?? item.at ?? "") >= since) add(provider(item.provider), "new", item.tokens.total);
      }
      return [...groups].sort(([a], [b]) => a < b ? -1 : 1).map(([name, group]) => ({ period, provider: name, ...group }));
    })
  };
}
