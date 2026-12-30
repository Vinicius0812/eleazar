import { isDeepStrictEqual } from "node:util";

import type Database from "better-sqlite3";

import { centerDimensions, type CenterDimension, type CenterFigures, type CenterFilter, type CenterRange, type ConsumptionCenter } from "../src/core/consumption-center-types.js";
import type { ConsumptionExport } from "../src/core/consumption-export.js";
import { consumptionTokenFields } from "../src/core/consumption.js";
import { pricedModel, pricedRates } from "./consumption-center-data.js";

/**
 * Recalculates the consumption center with SQL alone, over a synthetic database. It shares no sum, filter or grouping
 * with `src/core`: only the limits of the periods come from the reading. The dimensions that the product derives
 * (agent, purpose and origin) are not covered here, but by the unit tests.
 */
const columns = { projectId: "project_id", areaId: "area_id", provider: "provider", model: "model", taskId: "task_id", executionId: "execution_id", automationId: "automation_id",
  coordinationId: "coordination_id" } as const satisfies Partial<Record<CenterDimension, string>>;
type Checked = keyof typeof columns;
type Row = Record<string, number | string | null>;

const tokenColumns = { total: "total_tokens", input: "input_tokens", output: "output_tokens", thinking: "thinking_tokens", cacheRead: "cache_read_tokens", cacheWrite: "cache_write_tokens" } as const;
const figuresSql = ["COUNT(*) AS calls", ...Object.entries({ notStarted: "coverage = 'not_started'", pending: "coverage = 'pending'", withoutTotal: "coverage <> 'not_started' AND total_tokens IS NULL" })
  .map(([name, test]) => `COUNT(CASE WHEN ${test} THEN 1 END) AS ${name}`),
  ...consumptionTokenFields.flatMap((field) => [`SUM(${tokenColumns[field]}) AS ${field}`, `COUNT(${tokenColumns[field]}) AS ${field}Reported`])].join(", ");
const figuresOf = (row: Row): CenterFigures => ({
  calls: Number(row.calls), notStarted: Number(row.notStarted), pending: Number(row.pending), withoutTotal: Number(row.withoutTotal),
  tokens: Object.fromEntries(consumptionTokenFields.map((field) => [field, { total: row[field] as number | null, reported: Number(row[`${field}Reported`]) }])) as CenterFigures["tokens"]
});

export const checkedDimensions = Object.keys(columns) as Checked[];

/** Names of the indicators that differ from the SQL. Empty when everything matches. */
export function checkCenter(db: Database.Database, filter: CenterFilter, center: ConsumptionCenter, exported: ConsumptionExport): string[] {
  const { insights } = center;
  const by = center.group.by as Checked;
  if (!insights || !(by in columns) || centerDimensions.some((name) => filter[name] !== undefined && !(name in columns))) throw new Error("A conferência em SQL não cobre esta leitura.");
  const wrong: string[] = [];
  const same = (name: string, actual: unknown, expected: unknown) => { if (!isDeepStrictEqual(actual, expected)) wrong.push(name); };
  const close = (a: number, b: number) => Math.abs(a - b) <= Math.max(1, Math.abs(a), Math.abs(b)) * 1e-9;
  const ratio = (a: number, b: number) => b ? a / b : null;

  const query = (range: CenterRange | null, select: string, rest = ""): Row[] => {
    const active = checkedDimensions.filter((name) => filter[name] !== undefined);
    const conditions = [...(range ? ["at >= @since", "at < @until"] : []), ...active.map((name) => filter[name] === "~" ? `${columns[name]} IS NULL` : `${columns[name]} = @${name}`)];
    const values = { ...(range ?? {}), ...Object.fromEntries(active.filter((name) => filter[name] !== "~").map((name) => [name, filter[name]])) };
    return db.prepare(`WITH chosen AS (SELECT * FROM consumption_records ${conditions.length ? `WHERE ${conditions.join(" AND ")}` : ""}),
      sent AS (SELECT * FROM chosen WHERE coverage <> 'not_started') SELECT ${select} ${rest || "FROM chosen"}`).all(values) as Row[];
  };
  const one = (select: string, from: string) => query(center.range, select, from)[0]!;
  const figures = (range: CenterRange | null) => figuresOf(query(range, figuresSql)[0]!);

  same("totals", center.totals, figures(center.range));
  same("previous", center.previous, center.previousRange && figures(center.previousRange));
  const end = new Date(Date.parse(center.readAt) + 1).toISOString();
  for (const [name, { since, figures: own }] of Object.entries(center.calendar)) same(`calendar.${name}`, own, figures({ since, until: end }));

  const { buckets, undated } = center.timeline;
  buckets.forEach(({ since, until, figures: own }, index) => same(`timeline.${index}`, own, figures({ since, until })));
  same("timeline.undated", undated + buckets.reduce((sum, bucket) => sum + bucket.figures.calls, 0), center.totals.calls);

  const groups = (range: CenterRange | null) => new Map(query(range, `COALESCE(${columns[by]}, '~') AS name, ${figuresSql}`, `FROM chosen GROUP BY ${columns[by]}`).map((row) => [String(row.name), figuresOf(row)]));
  const [current, before] = [groups(center.range), center.previousRange && groups(center.previousRange)];
  const empty = figuresOf({ ...Object.fromEntries(consumptionTokenFields.map((field) => [field, null])), ...Object.fromEntries(["calls", "notStarted", "pending", "withoutTotal",
    ...consumptionTokenFields.map((field) => `${field}Reported`)].map((name) => [name, 0])) });
  same("export.groups", new Map(exported.groups.map((group) => [group.key, { figures: group.figures, previous: group.previous }])),
    new Map([...current].map(([key, own]) => [key, { figures: own, previous: before && (before.get(key) ?? empty) }])));
  same("export.totals", [exported.totals, exported.groups.length], [center.totals, center.group.count]);
  same("group.items", center.group.items, exported.groups.slice(0, center.group.items.length));
  same("group.rest", center.group.items.reduce((sum, item) => sum + item.figures.calls, center.group.rest?.calls ?? 0), center.totals.calls);

  const { efficiency, costs } = insights;
  const states = one(["completed", "failed", "cancelled", "interrupted"].map((state) => `COUNT(CASE WHEN state = '${state}' THEN 1 END) AS ${state}`).join(", ") +
    ", SUM(CASE WHEN state = 'completed' THEN duration_ms END) AS duration, COUNT(CASE WHEN state = 'completed' THEN duration_ms END) AS measured", "FROM sent");
  const [completed, failed, measured] = [Number(states.completed), Number(states.failed), Number(states.measured)];
  same("efficiency.success", efficiency.success, { rate: ratio(completed, completed + failed), completed, failed, cancelled: Number(states.cancelled), interrupted: Number(states.interrupted) });
  same("efficiency.duration", efficiency.duration, { averageMs: ratio(Number(states.duration), measured), measured, completed });

  const cache = one("COUNT(*) AS calls, COALESCE(SUM(cache_read_tokens), 0) AS read, COALESCE(SUM(input_tokens + cache_read_tokens + COALESCE(cache_write_tokens, 0)), 0) AS base",
    "FROM sent WHERE provider IN ('codex', 'claude') AND input_tokens IS NOT NULL AND cache_read_tokens IS NOT NULL");
  same("efficiency.cache", efficiency.cache, { rate: ratio(Number(cache.read), Number(cache.base)), read: cache.read, base: cache.base, calls: cache.calls });

  const waste = one("COUNT(*) AS calls, SUM(total_tokens) AS tokens, COUNT(*) - COUNT(total_tokens) AS withoutTotal", "FROM sent WHERE state = 'failed'");
  const { costs: _costs, ...ownWaste } = efficiency.waste;
  const whole = center.totals.tokens.total.total ?? 0;
  same("efficiency.waste", ownWaste, { calls: waste.calls, tokens: waste.tokens, withoutTotal: waste.withoutTotal, share: waste.tokens === null ? null : ratio(Number(waste.tokens), whole) });

  const tasks = one(`COUNT(*) AS total, COUNT(CASE WHEN done THEN 1 END) AS completed, COUNT(CASE WHEN done AND known = calls THEN 1 END) AS measured, SUM(CASE WHEN done AND known = calls THEN tokens END) AS tokens`,
    `FROM (SELECT t.status = 'completed' AS done, COUNT(*) AS calls, COUNT(s.total_tokens) AS known, SUM(s.total_tokens) AS tokens FROM sent s JOIN tasks t ON t.id = s.task_id GROUP BY s.task_id)`);
  same("efficiency.tasks", efficiency.tasks, { total: tasks.total, completed: tasks.completed });
  same("efficiency.tokensPerCompletedTask", efficiency.tokensPerCompletedTask, { value: ratio(Number(tasks.tokens), Number(tasks.measured)), tasks: tasks.measured });

  const rework = one(`COUNT(CASE WHEN turn = 1 THEN 1 END) AS tasks, COUNT(CASE WHEN turn = 2 THEN 1 END) AS repeated, COUNT(CASE WHEN turn > 1 THEN 1 END) AS extraExecutions,
    SUM(CASE WHEN turn > 1 THEN total_tokens END) AS extraTokens, COUNT(CASE WHEN turn > 1 AND total_tokens IS NULL THEN 1 END) AS extraWithoutTotal`,
    "FROM (SELECT total_tokens, ROW_NUMBER() OVER (PARTITION BY task_id ORDER BY COALESCE(at, '')) AS turn FROM sent WHERE task_id IS NOT NULL AND execution_id IS NOT NULL)");
  same("efficiency.rework", efficiency.rework, { ...rework });

  const priced = one(`COUNT(*) AS calls, COALESCE(SUM(input_tokens * ${pricedRates.input} + output_tokens * ${pricedRates.output} + COALESCE(cache_read_tokens, 0) * ${pricedRates.cacheRead}), 0) / 1000000.0 AS amount`,
    `FROM sent WHERE provider = '${pricedModel.provider}' AND model = '${pricedModel.model}' AND at IS NOT NULL AND input_tokens IS NOT NULL AND output_tokens IS NOT NULL`);
  same("costs.calls", [costs.total.calls, costs.total.priced], [center.totals.calls - center.totals.notStarted, priced.calls]);
  if (!close(costs.total.amounts.reduce((sum, { amount }) => sum + amount, 0), Number(priced.amount))) wrong.push("costs.amount");
  return wrong;
}
