import { budgetPeriodBounds } from "./consumption-budget.js";
import { consumptionTokenFields } from "./consumption.js";
import {
  centerDimensions, centerPeriods, maxCenterGroups, maxCenterOptions, type CenterBucket, type CenterDimension, type CenterFigures, type CenterFilter, type CenterGrouping,
  type CenterPeriod, type CenterRange, type CenterUnit, type ConsumptionCenter, type ConsumptionCenterStore, type ConsumptionFact
} from "./consumption-center-types.js";
import type { ConsumptionPlanStore } from "./consumption-insights-types.js";
import { consumptionInsights } from "./consumption-insights.js";
import type { ControlRoomStore } from "./control-room.js";
import { statusError } from "./errors.js";
import { unreportedFilter } from "./usage-history-types.js";

export type * from "./consumption-center-types.js";

const dayMs = 86_400_000;
const maxCustomDays = 3_660;
type Names = Pick<ControlRoomStore, "getProject" | "getArea" | "getAgentProfile">;

export function emptyFigures(): CenterFigures {
  const none = () => ({ total: null, reported: 0 });
  return { calls: 0, notStarted: 0, pending: 0, withoutTotal: 0,
    tokens: { total: none(), input: none(), output: none(), thinking: none(), cacheRead: none(), cacheWrite: none() } };
}

/** Each field is added only to itself. What was not reported stays unknown, never zero. */
export function addFact(figures: CenterFigures, { tokens, coverage }: ConsumptionFact): void {
  figures.calls += 1;
  if (coverage === "not_started") figures.notStarted += 1;
  else if (tokens.total === null) figures.withoutTotal += 1;
  if (coverage === "pending") figures.pending += 1;
  for (const field of consumptionTokenFields) {
    const value = tokens[field];
    if (value === null) continue;
    figures.tokens[field].total = (figures.tokens[field].total ?? 0) + value;
    figures.tokens[field].reported += 1;
  }
}

function mergeFigures(target: CenterFigures, other: CenterFigures): void {
  for (const name of ["calls", "notStarted", "pending", "withoutTotal"] as const) target[name] += other[name];
  for (const field of consumptionTokenFields) {
    const { total, reported } = other.tokens[field];
    if (total !== null) target.tokens[field].total = (target.tokens[field].total ?? 0) + total;
    target.tokens[field].reported += reported;
  }
}

function figuresOf(facts: readonly ConsumptionFact[]): CenterFigures {
  const figures = emptyFigures();
  for (const fact of facts) addFact(figures, fact);
  return figures;
}

/** Calendar arithmetic of Date, which keeps days of 23 and 25 hours right. */
const localDay = (date: Date, days = 0) => new Date(date.getFullYear(), date.getMonth(), date.getDate() + days);
const shiftDays = (date: Date, days: number) => {
  const shifted = new Date(date);
  shifted.setDate(shifted.getDate() + days);
  return shifted;
};
const earlier = (a: Date, b: Date) => a < b ? a : b;
const toRange = (since: Date, until: Date): CenterRange => ({ since: since.toISOString(), until: until.toISOString() });

function parseDay(value: string | undefined): Date {
  const [year, month, day] = /^\d{4}-\d{2}-\d{2}$/.test(value ?? "") ? value!.split("-").map(Number) as [number, number, number] : [0, 0, 0];
  const date = new Date(year, month - 1, day);
  if (year < 2000 || date.getFullYear() !== year || date.getMonth() !== month - 1 || date.getDate() !== day) throw statusError("Informe o início e o fim do período em datas válidas.", 400);
  return date;
}

/** Period and the one right before it, both cut at the same point while the current one is open. Null for the whole history. */
export function centerRanges({ period = "7d", from, to }: Pick<CenterFilter, "period" | "from" | "to">, now: Date): { range: CenterRange; previous: CenterRange } | null {
  if (!centerPeriods.includes(period)) throw statusError("Escolha um período válido.", 400);
  if (period !== "custom" && (from !== undefined || to !== undefined)) throw statusError("As datas só valem para o período personalizado.", 400);
  if (period === "all") return null;
  // A call made in this very millisecond is still inside.
  const end = new Date(now.getTime() + 1);
  const today = localDay(now);
  if (period === "month") {
    const since = new Date(now.getFullYear(), now.getMonth(), 1);
    const before = new Date(now.getFullYear(), now.getMonth() - 1, 1);
    // The previous month may be shorter: it never goes past its own end.
    const until = earlier(new Date(before.getFullYear(), before.getMonth(), end.getDate(), end.getHours(), end.getMinutes(), end.getSeconds(), end.getMilliseconds()), since);
    return { range: toRange(since, end), previous: toRange(before, end.getMonth() === now.getMonth() ? until : since) };
  }
  let [since, until, days] = [today, end, 1];
  if (period === "custom") {
    since = parseDay(from);
    const limit = localDay(parseDay(to), 1);
    days = Math.round((limit.getTime() - since.getTime()) / dayMs);
    if (days < 1) throw statusError("O início do período deve vir antes do fim.", 400);
    if (days > maxCustomDays) throw statusError("O período personalizado aceita até 10 anos.", 400);
    if (since > now) throw statusError("O período não pode começar no futuro.", 400);
    until = earlier(limit, end);
  } else if (period === "week") {
    days = 7;
    since = new Date(budgetPeriodBounds("weekly", now).since);
  } else if (period !== "today") {
    days = { "7d": 7, "30d": 30, "90d": 90 }[period];
    since = localDay(now, 1 - days);
  }
  return { range: toRange(since, until), previous: toRange(shiftDays(since, -days), earlier(shiftDays(until, -days), since)) };
}

function unitOf({ since, until }: CenterRange): CenterUnit {
  const days = (Date.parse(until) - Date.parse(since)) / dayMs;
  return days <= 1.1 ? "hour" : days <= 45 ? "day" : days <= 366 ? "week" : "month";
}

/** Limits of the buckets, in ISO. Weeks are counted from the start of the period, so both periods stay aligned. */
function edgesOf({ since, until }: CenterRange, unit: CenterUnit): string[] {
  const end = new Date(until);
  const next = (date: Date) => unit === "hour" ? new Date(date.getTime() + 3_600_000) : unit === "month" ? new Date(date.getFullYear(), date.getMonth() + 1, 1)
    : localDay(date, unit === "day" ? 1 : 7);
  const edges = [since];
  for (let edge = next(new Date(since)); edge < end; edge = next(edge)) edges.push(edge.toISOString());
  return [...edges, until];
}

function bucketsOf(facts: readonly ConsumptionFact[], edges: readonly string[]): { figures: CenterFigures[]; undated: number } {
  const figures = edges.slice(1).map(emptyFigures);
  let undated = 0;
  for (const fact of facts) {
    const { at } = fact;
    if (at === null || at < edges[0]! || at >= edges.at(-1)!) { undated += 1; continue; }
    let [low, high] = [0, figures.length - 1];
    while (low < high) {
      const middle = (low + high + 1) >> 1;
      if (edges[middle]! <= at) low = middle; else high = middle - 1;
    }
    addFact(figures[low]!, fact);
  }
  return { figures, undated };
}

/** The whole history starts at the first call with a usable time. */
function wholeRange(facts: readonly ConsumptionFact[], now: Date): CenterRange {
  let [first, last] = ["", ""];
  for (const { at } of facts) {
    if (at === null || at < "2000" || at >= "3000" || Number.isNaN(Date.parse(at))) continue;
    if (!first || at < first) first = at;
    if (at > last) last = at;
  }
  const end = Math.max(now.getTime(), last ? Date.parse(last) : 0) + 1;
  return toRange(localDay(first ? new Date(first) : now), new Date(end));
}

function timelineOf(current: readonly ConsumptionFact[], previous: readonly ConsumptionFact[], range: CenterRange, before: CenterRange | null): ConsumptionCenter["timeline"] {
  const unit = unitOf(range);
  const edges = edgesOf(range, unit);
  const { figures, undated } = bucketsOf(current, edges);
  const compared = before && bucketsOf(previous, edgesOf(before, unit)).figures;
  return { unit, undated, buckets: figures.map((item, index): CenterBucket => ({ since: edges[index]!, until: edges[index + 1]!, figures: item, previous: compared?.[index] ?? null })) };
}

const keyOf = (fact: ConsumptionFact, dimension: CenterDimension) => fact[dimension] ?? unreportedFilter;

function namesOf(store: ConsumptionCenterStore & Names, dimension: CenterDimension, keys: readonly string[]): (key: string) => string | null {
  const ids = keys.filter((key) => key !== unreportedFilter);
  switch (dimension) {
    case "projectId": return (key) => store.getProject(key)?.name ?? null;
    case "areaId": return (key) => store.getArea(key)?.name ?? null;
    case "agentId": return (key) => store.getAgentProfile(key)?.name ?? null;
    case "taskId": case "executionId": case "automationId": case "coordinationId": {
      const names = ids.length ? store.consumptionNames(dimension, ids) : new Map<string, string>();
      return (key) => names.get(key) ?? null;
    }
    default: return () => null;
  }
}

function groupingOf(store: ConsumptionCenterStore & Names, by: CenterDimension, current: readonly ConsumptionFact[], previous: readonly ConsumptionFact[] | null, limit = maxCenterGroups): CenterGrouping {
  const sum = (facts: readonly ConsumptionFact[]) => {
    const groups = new Map<string, CenterFigures>();
    for (const fact of facts) {
      const key = keyOf(fact, by);
      let figures = groups.get(key);
      if (!figures) groups.set(key, figures = emptyFigures());
      addFact(figures, fact);
    }
    return groups;
  };
  const before = previous && sum(previous);
  const size = ({ tokens }: CenterFigures) => tokens.total.total ?? -1;
  const sorted = [...sum(current)].sort(([a, left], [b, right]) => size(right) - size(left) || right.calls - left.calls || (a < b ? -1 : 1));
  const shown = sorted.slice(0, limit);
  const name = namesOf(store, by, shown.map(([key]) => key));
  let rest: CenterFigures | null = null;
  for (const [, figures] of sorted.slice(limit)) mergeFigures(rest ??= emptyFigures(), figures);
  return { by, count: sorted.length, rest,
    items: shown.map(([key, figures]) => ({ key, label: key === unreportedFilter ? null : name(key), figures, previous: before ? before.get(key) ?? emptyFigures() : null })) };
}

/**
 * Applies the filters and, in the same pass, finds what each one could choose given the others: a fact refused by a
 * single filter is still an option of that filter.
 */
function select(facts: readonly ConsumptionFact[], filter: CenterFilter): { selected: ConsumptionFact[]; found: Map<CenterDimension, Map<string, string>> } {
  const active = centerDimensions.filter((dimension) => filter[dimension] !== undefined);
  const found = new Map(centerDimensions.map((dimension) => [dimension, new Map<string, string>()]));
  const offer = (dimension: CenterDimension, fact: ConsumptionFact) => {
    const values = found.get(dimension)!;
    const key = keyOf(fact, dimension);
    if ((values.get(key) ?? "") <= (fact.at ?? "")) values.set(key, fact.at ?? "");
  };
  const selected = facts.filter((fact) => {
    const refused = active.filter((dimension) => keyOf(fact, dimension) !== filter[dimension]);
    if (refused.length === 0) for (const dimension of centerDimensions) offer(dimension, fact);
    else if (refused.length === 1) offer(refused[0]!, fact);
    return refused.length === 0;
  });
  return { selected, found };
}

function optionsOf(store: ConsumptionCenterStore & Names, found: Map<CenterDimension, Map<string, string>>, filter: CenterFilter): ConsumptionCenter["options"] {
  return Object.fromEntries(centerDimensions.map((dimension) => {
    // The most recent ones are the likely choices when there are too many.
    const recent = [...found.get(dimension)!].sort(([a, left], [b, right]) => left === right ? (a < b ? -1 : 1) : left < right ? 1 : -1).map(([key]) => key);
    const chosen = filter[dimension];
    const values = [...new Set([...(chosen === undefined ? [] : [chosen]), ...recent.slice(0, maxCenterOptions)])];
    const name = namesOf(store, dimension, values);
    return [dimension, { more: recent.length > maxCenterOptions, items: values.map((value) => ({ value, label: value === unreportedFilter ? null : name(value) })) }];
  })) as ConsumptionCenter["options"];
}

/**
 * Everything the consumption center shows, from the records in use. It only reads. Tokens are never estimated; costs and projections say that they are.
 * `groupLimit` only changes how many rows `group` lists: the export asks for all of them.
 */
export function consumptionCenter(store: ConsumptionCenterStore & Names & Partial<Pick<ConsumptionPlanStore, "consumptionPlan">>, filter: CenterFilter, now = new Date(), groupLimit = maxCenterGroups): ConsumptionCenter {
  const period: CenterPeriod = filter.period ?? "7d";
  const by = filter.groupBy ?? "projectId";
  if (!centerDimensions.includes(by)) throw statusError("Escolha um agrupamento válido.", 400);
  for (const dimension of centerDimensions) {
    const value = filter[dimension];
    if (value !== undefined && (typeof value !== "string" || !value || value.length > 300)) throw statusError("Filtro de consumo inválido.", 400);
  }
  const ranges = centerRanges(filter, now);
  const end = new Date(now.getTime() + 1).toISOString();
  const calendarSince = { daily: budgetPeriodBounds("daily", now).since, weekly: budgetPeriodBounds("weekly", now).since, monthly: budgetPeriodBounds("monthly", now).since };
  const calendarStart = calendarSince.weekly < calendarSince.monthly ? calendarSince.weekly : calendarSince.monthly;

  // One reading when it covers the calendar; a period in the past does not load everything up to today.
  const adjacent = !ranges || ranges.range.until >= calendarStart;
  const start = !ranges ? null : adjacent && calendarStart < ranges.previous.since ? calendarStart : ranges.previous.since;
  const main = store.readConsumptionFacts({ since: start, until: !ranges ? null : adjacent ? end : ranges.range.until });
  const inside = (facts: readonly ConsumptionFact[], { since, until }: CenterRange) => facts.filter(({ at }) => at !== null && at >= since && at < until);
  const { selected: current, found } = select(ranges ? inside(main.facts, ranges.range) : main.facts, filter);
  const active = centerDimensions.filter((dimension) => filter[dimension] !== undefined);
  const filtered = (facts: readonly ConsumptionFact[]) => active.length ? facts.filter((fact) => active.every((dimension) => keyOf(fact, dimension) === filter[dimension])) : facts;
  const previous = ranges && filtered(inside(main.facts, ranges.previous));
  const recent = filtered(inside(adjacent ? main.facts : store.readConsumptionFacts({ since: calendarStart, until: end }).facts, { since: calendarStart, until: end }));
  const calendar = (name: keyof typeof calendarSince) => ({ since: calendarSince[name], figures: figuresOf(recent.filter(({ at }) => at! >= calendarSince[name])) });

  return {
    reading: main.reading, readAt: now.toISOString(), period, range: ranges?.range ?? null, previousRange: ranges?.previous ?? null,
    totals: figuresOf(current), previous: previous && figuresOf(previous),
    calendar: { daily: calendar("daily"), weekly: calendar("weekly"), monthly: calendar("monthly") },
    timeline: timelineOf(current, previous ?? [], ranges?.range ?? wholeRange(current, now), ranges?.previous ?? null),
    providers: groupingOf(store, "provider", current, previous), models: groupingOf(store, "model", current, previous), group: groupingOf(store, by, current, previous, groupLimit),
    options: optionsOf(store, found, filter),
    ...(store.consumptionPlan ? { insights: consumptionInsights({ facts: current, plan: store.consumptionPlan(now), range: ranges?.range ?? null, provider: filter.provider,
      nameOf: (dimension, keys) => namesOf(store, dimension, keys), now }) } : {})
  };
}
