import { budgetApplies, type BudgetSettings, type BudgetStatus } from "./consumption-budget.js";
import { maxCenterGroups, type CenterDimension, type CenterRange, type ConsumptionFact } from "./consumption-center-types.js";
import {
  billings, missingCosts, priceChannels, projectionMinimum, type Billing, type BudgetActivity, type BudgetProjection, type Charge, type ChargeInput, type ConsumptionEfficiency,
  type ConsumptionInsights, type ConsumptionPlan, type CostAmount, type CostFigures, type CostGrouping, type HighProject, type MissingCost, type PriceChannel, type PriceInput,
  type PriceRates, type PriceVersion, type Recommendation
} from "./consumption-insights-types.js";
import { statusError } from "./errors.js";
import { unreportedFilter } from "./usage-history-types.js";

/** Costs, efficiency and outlook over the facts of the consumption center. Pure: it opens no store and decides nothing. */

const dayMs = 86_400_000;
const perMillion = 1_000_000;
const maxRate = 1_000_000;
const maxAmount = 1_000_000_000;
const maxUnpriced = 20;
/** Input outside the cache and reasoning inside the output: see docs/contrato-consumo.md. */
const confirmedComposition: ReadonlySet<string> = new Set(["codex", "claude"]);

// Input

function exactFields(value: unknown, names: readonly string[], message: string): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value) || Object.keys(value).length !== names.length || names.some((name) => !Object.hasOwn(value, name))) throw statusError(message, 400);
  return value as Record<string, unknown>;
}
function text(value: unknown, message: string): string {
  if (typeof value !== "string" || !value.trim() || value.trim().length > 200 || value.trim() === unreportedFilter) throw statusError(message, 400);
  return value.trim();
}
function amountOf(value: unknown, limit: number, message: string): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0 || value > limit) throw statusError(message, 400);
  return value;
}
function currencyOf(value: unknown): string {
  if (typeof value !== "string" || !/^[A-Z]{3}$/.test(value)) throw statusError("Informe a moeda com três letras maiúsculas, como USD ou BRL.", 400);
  return value;
}
function billingOf(value: unknown): Billing {
  if (!billings.includes(value as Billing)) throw statusError("Escolha a forma de cobrança: API, assinatura ou créditos adicionais.", 400);
  return value as Billing;
}

/** Complete prices only. Nothing is presumed: every omitted field is refused. */
export function parsePrice(input: unknown): PriceInput {
  const raw = exactFields(input, ["provider", "model", "channel", "billing", "currency", "rates", "effectiveFrom"], "Preço inválido.");
  if (!priceChannels.includes(raw.channel as PriceChannel)) throw statusError("Escolha o canal do preço: agente ou API.", 400);
  const channel = raw.channel as PriceChannel;
  const billing = billingOf(raw.billing);
  if (channel === "api" && billing !== "api") throw statusError("Chamadas feitas pela API são cobradas como API.", 400);
  let rates: PriceRates | null = null;
  if (raw.rates !== null) {
    const { input: entry, output, cacheRead, cacheWrite } = exactFields(raw.rates, ["input", "output", "cacheRead", "cacheWrite"], "Preço inválido.");
    const rate = (value: unknown) => amountOf(value, maxRate, "Informe preços por milhão de tokens entre 0 e 1.000.000.");
    rates = { input: rate(entry), output: rate(output), cacheRead: cacheRead === null ? null : rate(cacheRead), cacheWrite: cacheWrite === null ? null : rate(cacheWrite) };
  }
  let effectiveFrom: string | null = null;
  if (raw.effectiveFrom !== null) {
    const time = typeof raw.effectiveFrom === "string" && /^\d{4}-\d{2}-\d{2}T/.test(raw.effectiveFrom) ? Date.parse(raw.effectiveFrom) : Number.NaN;
    if (Number.isNaN(time) || time < Date.UTC(2000, 0, 1) || time >= Date.UTC(3000, 0, 1)) throw statusError("Informe um início de vigência válido.", 400);
    effectiveFrom = new Date(time).toISOString();
  }
  return { provider: text(raw.provider, "Informe o provedor do preço."), model: text(raw.model, "Informe o modelo do preço."), channel, billing, currency: currencyOf(raw.currency), rates, effectiveFrom };
}

export function parseCharge(input: unknown): ChargeInput {
  const raw = exactFields(input, ["provider", "billing", "amount", "currency", "chargedOn"], "Cobrança inválida.");
  const day = typeof raw.chargedOn === "string" && /^[2-9]\d{3}-\d{2}-\d{2}$/.test(raw.chargedOn) ? raw.chargedOn : "";
  const time = Date.parse(`${day}T00:00:00.000Z`);
  if (!day || Number.isNaN(time) || new Date(time).toISOString().slice(0, 10) !== day) throw statusError("Informe a data da cobrança.", 400);
  return { provider: text(raw.provider, "Informe o provedor da cobrança."), billing: billingOf(raw.billing), amount: amountOf(raw.amount, maxAmount, "Informe um valor cobrado válido."),
    currency: currencyOf(raw.currency), chargedOn: day };
}

const samePrice = (a: Pick<PriceInput, "provider" | "model" | "channel">, b: Pick<PriceInput, "provider" | "model" | "channel">) =>
  a.provider === b.provider && a.model === b.model && a.channel === b.channel;

/**
 * When the new version starts. Time already covered by a price is closed: a change starts now or later, so no cost
 * already calculated moves. Before the first version there was no price, and that part may still receive one.
 */
export function priceStart(existing: readonly PriceVersion[], price: PriceInput, now: Date): string {
  const current = now.toISOString();
  const start = price.effectiveFrom ?? current;
  const first = existing.filter((item) => samePrice(item, price)).reduce<string | null>((oldest, item) => oldest === null || item.effectiveFrom < oldest ? item.effectiveFrom : oldest, null);
  if (first !== null && start >= first && start < current) throw statusError("Este modelo já tem preço nessa data. Uma mudança só vale de agora em diante, para não alterar custos já calculados.", 409);
  return start;
}

// Costs

type FactCost = { missing: MissingCost } | { version: PriceVersion; amount: number; partial: boolean } | null;
const priceKey = (provider: string, model: string, channel: PriceChannel) => JSON.stringify([provider, model, channel]);

/** Cost of one call by the price in force when it started. Null when nothing was sent. */
export function costReader(prices: readonly PriceVersion[]): (fact: Pick<ConsumptionFact, "provider" | "model" | "channel" | "at" | "tokens" | "coverage">) => FactCost {
  const versions = new Map<string, PriceVersion[]>();
  for (const item of prices) {
    const key = priceKey(item.provider, item.model, item.channel);
    const same = versions.get(key);
    if (same) same.push(item); else versions.set(key, [item]);
  }
  // With the same start, the last one recorded wins: that is how a scheduled price is corrected.
  for (const same of versions.values()) same.sort((a, b) => a.effectiveFrom === b.effectiveFrom ? a.id - b.id : a.effectiveFrom < b.effectiveFrom ? -1 : 1);
  return ({ provider, model, channel, at, tokens, coverage }) => {
    if (coverage === "not_started") return null;
    if (provider === null || model === null) return { missing: "no_model" };
    if (at === null) return { missing: "undated" };
    const version = versions.get(priceKey(provider, model, channel))?.filter((item) => item.effectiveFrom <= at).at(-1);
    if (!version?.rates) return { missing: "no_price" };
    if (tokens.input === null || tokens.output === null) return { missing: "no_breakdown" };
    if (!confirmedComposition.has(provider) && (tokens.cacheRead || tokens.cacheWrite || tokens.thinking)) return { missing: "composition" };
    let amount = tokens.input * version.rates.input + tokens.output * version.rates.output;
    let partial = false;
    for (const field of ["cacheRead", "cacheWrite"] as const) {
      const [count, rate] = [tokens[field], version.rates[field]];
      if (count !== null && rate !== null) amount += count * rate;
      // Tokens without a rate, or a rate without a count: part of the cost is unknown.
      else if (count || rate) partial = true;
    }
    return { version, amount: amount / perMillion, partial };
  };
}

export const emptyCosts = (): CostFigures => ({ calls: 0, priced: 0, missing: Object.fromEntries(missingCosts.map((name) => [name, 0])) as CostFigures["missing"], amounts: [] });

function addAmount(costs: CostFigures, { billing, currency, amount, calls, partial }: CostAmount): void {
  const same = costs.amounts.find((item) => item.billing === billing && item.currency === currency);
  if (!same) { costs.amounts.push({ billing, currency, amount, calls, partial }); return; }
  same.amount += amount;
  same.calls += calls;
  same.partial += partial;
}
function addCost(costs: CostFigures, cost: FactCost): void {
  if (!cost) return;
  costs.calls += 1;
  if ("missing" in cost) { costs.missing[cost.missing] += 1; return; }
  costs.priced += 1;
  addAmount(costs, { billing: cost.version.billing, currency: cost.version.currency, amount: cost.amount, calls: 1, partial: cost.partial ? 1 : 0 });
}
function mergeCosts(target: CostFigures, other: CostFigures): void {
  target.calls += other.calls;
  target.priced += other.priced;
  for (const name of missingCosts) target.missing[name] += other.missing[name];
  for (const item of other.amounts) addAmount(target, item);
}

type NameOf = (dimension: CenterDimension, keys: readonly string[]) => (key: string) => string | null;
type PricedFact = { fact: ConsumptionFact; cost: FactCost };

/** Ordered by priced calls: amounts of different currencies cannot be compared. */
function costGrouping(by: CenterDimension, facts: readonly PricedFact[], nameOf: NameOf): CostGrouping {
  const groups = new Map<string, CostFigures>();
  for (const { fact, cost } of facts) {
    const key = fact[by] ?? unreportedFilter;
    let costs = groups.get(key);
    if (!costs) groups.set(key, costs = emptyCosts());
    addCost(costs, cost);
  }
  const single = new Set([...groups.values()].flatMap(({ amounts }) => amounts.map(({ billing, currency }) => `${billing}:${currency}`))).size === 1;
  const size = (costs: CostFigures) => single ? costs.amounts[0]?.amount ?? -1 : costs.priced;
  const sorted = [...groups].sort(([a, left], [b, right]) => size(right) - size(left) || right.calls - left.calls || (a < b ? -1 : 1));
  const shown = sorted.slice(0, maxCenterGroups);
  const name = nameOf(by, shown.map(([key]) => key));
  let rest: CostFigures | null = null;
  for (const [, costs] of sorted.slice(maxCenterGroups)) mergeCosts(rest ??= emptyCosts(), costs);
  return { by, count: sorted.length, rest, items: shown.map(([key, costs]) => ({ key, label: key === unreportedFilter ? null : name(key), costs })) };
}

function unpricedOf(facts: readonly PricedFact[]): ConsumptionInsights["unpriced"] {
  const models = new Map<string, ConsumptionInsights["unpriced"]["items"][number]>();
  for (const { fact: { provider, model, channel }, cost } of facts) {
    if (!cost || !("missing" in cost) || cost.missing !== "no_price" || provider === null || model === null) continue;
    const key = priceKey(provider, model, channel);
    const same = models.get(key);
    if (same) same.calls += 1; else models.set(key, { provider, model, channel, calls: 1 });
  }
  return { count: models.size, items: [...models.values()].sort((a, b) => b.calls - a.calls || (a.model < b.model ? -1 : 1)).slice(0, maxUnpriced) };
}

const localDay = (date: Date) => `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`;
function chargesOf(charges: readonly Charge[], range: CenterRange | null, provider: string | undefined): ConsumptionInsights["charges"] {
  const [from, to] = range ? [localDay(new Date(range.since)), localDay(new Date(Date.parse(range.until) - 1))] : ["", "9999"];
  const items = charges.filter((item) => item.chargedOn >= from && item.chargedOn <= to && (provider === undefined || item.provider === provider));
  const totals: ConsumptionInsights["charges"]["totals"] = [];
  for (const { billing, currency, amount } of items) {
    const same = totals.find((item) => item.billing === billing && item.currency === currency);
    if (same) same.amount += amount; else totals.push({ billing, currency, amount });
  }
  return { items, totals };
}

// Efficiency

function efficiencyOf(facts: readonly PricedFact[]): ConsumptionEfficiency {
  const sent = facts.filter(({ fact }) => fact.coverage !== "not_started");
  const byTask = new Map<string, PricedFact[]>();
  for (const item of sent) {
    const { taskId } = item.fact;
    if (taskId === null) continue;
    const same = byTask.get(taskId);
    if (same) same.push(item); else byTask.set(taskId, [item]);
  }
  const tasks = [...byTask.values()];
  const completed = tasks.filter((items) => items.some(({ fact }) => fact.taskCompleted === true));
  const measured = completed.filter((items) => items.every(({ fact }) => fact.tokens.total !== null));
  const sumTotals = (items: readonly PricedFact[]) => items.reduce((sum, { fact }) => sum + (fact.tokens.total ?? 0), 0);

  const costs = new Map<string, { billing: Billing; currency: string; sum: number; tasks: number }>();
  for (const items of completed) {
    const own = emptyCosts();
    for (const { cost } of items) addCost(own, cost);
    const [only] = own.amounts;
    if (!only || own.amounts.length > 1 || own.priced !== own.calls || only.partial) continue;
    const key = `${only.billing}:${only.currency}`;
    const group = costs.get(key) ?? { billing: only.billing, currency: only.currency, sum: 0, tasks: 0 };
    costs.set(key, group);
    group.sum += only.amount;
    group.tasks += 1;
  }

  const count = (state: ConsumptionFact["state"]) => sent.filter(({ fact }) => fact.state === state).length;
  const [done, failed] = [count("completed"), count("failed")];
  const durations = sent.flatMap(({ fact }) => fact.state === "completed" && fact.durationMs !== null ? [fact.durationMs] : []);

  const attempts = tasks.map((items) => items.filter(({ fact }) => fact.executionId !== null).sort((a, b) => (a.fact.at ?? "") < (b.fact.at ?? "") ? -1 : 1)).filter((items) => items.length > 0);
  const extra = attempts.flatMap((items) => items.slice(1));
  const known = (items: readonly PricedFact[]) => items.filter(({ fact }) => fact.tokens.total !== null);

  const cached = sent.filter(({ fact: { provider, tokens } }) => provider !== null && confirmedComposition.has(provider) && tokens.input !== null && tokens.cacheRead !== null);
  const read = cached.reduce((sum, { fact }) => sum + fact.tokens.cacheRead!, 0);
  const base = cached.reduce((sum, { fact }) => sum + fact.tokens.input! + (fact.tokens.cacheWrite ?? 0), read);

  const failures = sent.filter(({ fact }) => fact.state === "failed");
  const failureCosts = emptyCosts();
  for (const { cost } of failures) addCost(failureCosts, cost);
  const [wasted, whole] = [known(failures), sumTotals(sent)];
  return {
    tasks: { total: tasks.length, completed: completed.length },
    tokensPerCompletedTask: { value: measured.length ? measured.reduce((sum, items) => sum + sumTotals(items), 0) / measured.length : null, tasks: measured.length },
    costPerCompletedTask: [...costs.values()].map(({ billing, currency, sum, tasks: total }) => ({ billing, currency, value: sum / total, tasks: total })),
    success: { rate: done + failed ? done / (done + failed) : null, completed: done, failed, cancelled: count("cancelled"), interrupted: count("interrupted") },
    duration: { averageMs: durations.length ? durations.reduce((sum, value) => sum + value, 0) / durations.length : null, measured: durations.length, completed: done },
    rework: { tasks: attempts.length, repeated: attempts.filter((items) => items.length > 1).length, extraExecutions: extra.length,
      extraTokens: known(extra).length ? sumTotals(extra) : null, extraWithoutTotal: extra.length - known(extra).length },
    cache: { rate: base ? read / base : null, read, base, calls: cached.length },
    waste: { calls: failures.length, tokens: wasted.length ? sumTotals(failures) : null, withoutTotal: failures.length - wasted.length,
      share: wasted.length && whole ? sumTotals(failures) / whole : null, costs: failureCosts }
  };
}

// Budgets

/** Average pace of the current period, only with enough calls spread over it. It never feeds the blocks nor the router. */
export function projectBudget(budget: BudgetStatus, activity: readonly BudgetActivity[], blockPercent: number, now: Date): BudgetProjection {
  if (budget.state === "blocked") return { state: "reached" };
  const own = activity.filter((item) => item.at >= budget.since && item.at <= now.toISOString() && budgetApplies(budget, item));
  const slots = new Set(own.map(({ at }) => {
    const date = new Date(at);
    return budget.period === "daily" ? Math.floor(date.getTime() / 3_600_000) : localDay(date);
  })).size;
  const elapsed = now.getTime() - Date.parse(budget.since);
  if (own.length < projectionMinimum.calls || slots < projectionMinimum.slots || elapsed <= 0 || budget.used <= 0) return { state: "insufficient", calls: own.length, slots };
  const reaches = now.getTime() + (budget.limit * blockPercent / 100 - budget.used) * elapsed / budget.used;
  return { state: "estimate", calls: own.length, slots, tokensPerDay: Math.round(budget.used / elapsed * dayMs),
    reachesAt: reaches < Date.parse(budget.renewsAt) ? new Date(reaches).toISOString() : null, minimum: budget.withoutTotal > 0 };
}

const highShare = 40;
const minimumCalls = 5;
/** Projects that concentrate the known tokens. Needs at least two projects and a few measured calls. */
function highProjectsOf(facts: readonly PricedFact[], { rules }: BudgetSettings, nameOf: NameOf): HighProject[] {
  const projects = new Map<string, { tokens: number; calls: number; withoutTotal: number }>();
  for (const { fact: { projectId, tokens, coverage } } of facts) {
    if (projectId === null || coverage === "not_started") continue;
    const own = projects.get(projectId) ?? { tokens: 0, calls: 0, withoutTotal: 0 };
    projects.set(projectId, own);
    own.calls += 1;
    if (tokens.total === null) own.withoutTotal += 1; else own.tokens += tokens.total;
  }
  const whole = [...projects.values()].reduce((sum, { tokens }) => sum + tokens, 0);
  if (projects.size < 2 || !whole) return [];
  const high = [...projects].filter(([, { tokens, calls, withoutTotal }]) => calls - withoutTotal >= minimumCalls && tokens * 100 >= whole * highShare).sort(([, a], [, b]) => b.tokens - a.tokens);
  const name = nameOf("projectId", high.map(([key]) => key));
  return high.map(([key, own]) => ({ key, label: name(key), ...own, share: own.tokens / whole * 100, budgeted: rules.some(({ scope, target }) => scope === "project" && target === key) }));
}

function recommend({ efficiency: { success, rework }, budgets, highProjects, unpriced }: Omit<ConsumptionInsights, "recommendations">, facts: readonly PricedFact[]): Recommendation[] {
  const items: Recommendation[] = [];
  const budget = (code: "budget_blocked" | "budget_near" | "budget_projection", count: number) => { if (count) items.push({ code, count }); };
  budget("budget_blocked", budgets.items.filter(({ state }) => state === "blocked").length);
  budget("budget_near", budgets.items.filter(({ state }) => state === "warning" || state === "critical").length);
  budget("budget_projection", budgets.items.filter(({ projection }) => projection.state === "estimate" && projection.reachesAt !== null).length);
  for (const { key, label, share, budgeted } of highProjects) if (!budgeted) items.push({ code: "project_without_budget", key, label, percent: share });
  const share = (code: "failures" | "missing_totals" | "rework", count: number, base: number, percent: number) => {
    if (base >= minimumCalls && count * 100 >= base * percent) items.push({ code, count, base });
  };
  share("failures", success.failed, success.completed + success.failed, 20);
  share("rework", rework.repeated, rework.tasks, 30);
  const sent = facts.filter(({ fact }) => fact.coverage === "reported" || fact.coverage === "unavailable");
  share("missing_totals", sent.filter(({ fact }) => fact.tokens.total === null).length, sent.length, 20);
  if (unpriced.count) items.push({ code: "unpriced", count: unpriced.count });
  return items;
}

/** `facts` are the ones already selected by the period and the filters. */
export function consumptionInsights({ facts, plan, range, provider, nameOf, now }: {
  facts: readonly ConsumptionFact[]; plan: ConsumptionPlan; range: CenterRange | null; provider: string | undefined; nameOf: NameOf; now: Date;
}): ConsumptionInsights {
  const costOf = costReader(plan.prices);
  const priced = facts.map((fact): PricedFact => ({ fact, cost: costOf(fact) }));
  const total = emptyCosts();
  for (const { cost } of priced) addCost(total, cost);

  const { stage, budget, budgets } = plan.view;
  const targets = (scope: BudgetStatus["scope"]) => [...new Set([...budgets, ...plan.events].flatMap((item) => item.scope === scope && item.target !== null ? [item.target] : []))];
  const [projectName, automationName] = [nameOf("projectId", targets("project")), nameOf("automationId", targets("automation"))];
  const label = ({ scope, target }: Pick<BudgetStatus, "scope" | "target">) => target === null ? null : scope === "project" ? projectName(target) : scope === "automation" ? automationName(target) : null;

  const insights: Omit<ConsumptionInsights, "recommendations"> = {
    costs: { total, providers: costGrouping("provider", priced, nameOf), projects: costGrouping("projectId", priced, nameOf), tasks: costGrouping("taskId", priced, nameOf) },
    unpriced: unpricedOf(priced), prices: plan.prices, charges: chargesOf(plan.charges, range, provider), efficiency: efficiencyOf(priced),
    budgets: { stage, alerts: budget.alerts, blockPercent: budget.blockPercent,
      items: budgets.map((item) => ({ ...item, label: label(item), projection: projectBudget(item, plan.activity, budget.blockPercent, now) })),
      events: plan.events.map((item) => ({ ...item, label: label(item) })) },
    highProjects: highProjectsOf(priced, budget, nameOf)
  };
  return { ...insights, recommendations: recommend(insights, priced) };
}
