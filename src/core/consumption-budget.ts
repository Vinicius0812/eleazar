/**
 * Which source the product reads the consumption from, and the local budgets over the unified registry. Shared with the
 * browser: no Node imports here. A local budget only counts what Eleazar recorded; it never changes the account's quota.
 */

/**
 * "legacy": every reading uses the original records. "history": the usage history and the provider cards read the
 * registry. "budget": the budgets, the router and the blocks read it too. Each stage includes the one before.
 */
export const consumptionStages = ["legacy", "history", "budget"] as const;
export type ConsumptionStage = (typeof consumptionStages)[number];

export const budgetScopes = ["global", "provider", "project", "automation"] as const;
export type BudgetScope = (typeof budgetScopes)[number];
export const budgetPeriods = ["daily", "weekly", "monthly"] as const;
export type BudgetPeriod = (typeof budgetPeriods)[number];
export type LocalUsagePeriod = BudgetPeriod | "total";
export const maxBudgetRules = 100;

export interface BudgetRule {
  scope: BudgetScope;
  /** Id of the provider, project or automation. Null only for the global scope. */
  target: string | null;
  period: BudgetPeriod;
  /** Tokens. */
  limit: number;
}
export interface BudgetSettings {
  /** Two increasing percentages, both up to `blockPercent`. */
  alerts: [number, number];
  /** From here on nothing new is sent. What is left up to 100% is the reserve. */
  blockPercent: number;
  rules: BudgetRule[];
}
export const defaultBudgetSettings: Readonly<BudgetSettings> = { alerts: [70, 85], blockPercent: 90, rules: [] };

export interface ConsumptionSettings { stage: ConsumptionStage; changedAt: string | null; budget: BudgetSettings }
export const defaultConsumptionSettings = (): ConsumptionSettings => ({ stage: "legacy", changedAt: null, budget: { ...defaultBudgetSettings, alerts: [70, 85], rules: [] } });

/** `tokens` is null when no call reported a total. While `withoutTotal` is above zero, the sum is only a minimum. */
export interface PeriodFigures { tokens: number | null; calls: number; withoutTotal: number }
/** Sum of the registry for one combination of provider, project and automation. */
export interface BudgetUsageRow {
  provider: string | null;
  projectId: string | null;
  automationId: string | null;
  /** Billed by API key, outside the account of the agent. */
  api: boolean;
  figures: Record<LocalUsagePeriod, PeriodFigures>;
}
export type ProviderLocalUsage = Record<LocalUsagePeriod, PeriodFigures & { /** Part of `tokens` billed by API key. */ apiTokens: number | null }>;

export type BudgetState = "ok" | "warning" | "critical" | "blocked";
export interface BudgetStatus extends BudgetRule {
  /** In flight in this host. Kept separate from the measured figures. */
  pending?: { calls: number; estimatedTokens: number | null; withoutEstimate: number };
  /** "card": the daily budget of the provider card, which already existed. */
  source: "rule" | "card";
  used: number;
  /** Calls of the period that may have consumed without a known total. They are never estimated. */
  withoutTotal: number;
  /** Rounded down to one decimal, so it never shows a limit that was not reached. */
  percent: number;
  state: BudgetState;
  since: string;
  renewsAt: string;
}
/** The call about to be made. A provider still unknown only meets the other scopes. */
export interface BudgetCall { provider: string | null; projectId: string | null; automationId?: string | null }

export interface ConsumptionView extends ConsumptionSettings {
  /** Empty in the "legacy" stage. In "history" they are only a preview: nothing is blocked. */
  budgets: BudgetStatus[];
}
export interface ConsumptionReadingStore {
  consumptionView(now?: Date): ConsumptionView;
  /** Changes only the budgets, never the stage. */
  saveBudgetSettings(settings: BudgetSettings): void;
  /** By provider. Null in the "legacy" stage. */
  localUsage(now?: Date): Map<string, ProviderLocalUsage> | null;
}

/** Calendar of the computer: the day starts at midnight, the week on Monday and the month on day 1. */
export function budgetPeriodBounds(period: BudgetPeriod, now: Date): { since: string; renewsAt: string } {
  const [year, month, day] = [now.getFullYear(), now.getMonth(), now.getDate()];
  // The calendar arithmetic of Date keeps days of 23 and 25 hours right.
  const at = (m: number, d: number) => new Date(year, m, d).toISOString();
  if (period === "monthly") return { since: at(month, 1), renewsAt: at(month + 1, 1) };
  if (period === "daily") return { since: at(month, day), renewsAt: at(month, day + 1) };
  const monday = day - (now.getDay() + 6) % 7;
  return { since: at(month, monday), renewsAt: at(month, monday + 7) };
}

export function budgetApplies(rule: Pick<BudgetRule, "scope" | "target">, call: BudgetCall): boolean {
  switch (rule.scope) {
    case "global": return true;
    case "provider": return rule.target !== null && rule.target === call.provider;
    case "project": return rule.target !== null && rule.target === call.projectId;
    case "automation": return rule.target !== null && rule.target === (call.automationId ?? null);
  }
}

export function evaluateBudgets(settings: BudgetSettings, cards: ReadonlyArray<{ provider: string; limit: number }>, rows: readonly BudgetUsageRow[], now: Date): BudgetStatus[] {
  const rules: Array<BudgetRule & Pick<BudgetStatus, "source">> = [
    ...settings.rules.map((rule) => ({ ...rule, source: "rule" as const })),
    ...cards.map(({ provider, limit }) => ({ scope: "provider" as const, target: provider, period: "daily" as const, limit, source: "card" as const }))
  ];
  return rules.map((rule): BudgetStatus => {
    const own = rows.filter((row) => budgetApplies(rule, row)).map(({ figures }) => figures[rule.period]);
    const used = own.reduce((sum, { tokens }) => sum + (tokens ?? 0), 0);
    const reached = (percent: number) => used * 100 >= percent * rule.limit;
    return {
      ...rule, used, withoutTotal: own.reduce((sum, item) => sum + item.withoutTotal, 0), percent: Math.floor(used * 1_000 / rule.limit) / 10,
      state: reached(settings.blockPercent) ? "blocked" : reached(settings.alerts[1]) ? "critical" : reached(settings.alerts[0]) ? "warning" : "ok",
      ...budgetPeriodBounds(rule.period, now)
    };
  });
}

/** The budget closest to its limit, with the blocked ones first. */
export function tightestBudget(budgets: readonly BudgetStatus[]): BudgetStatus | null {
  return budgets.reduce<BudgetStatus | null>((worst, item) => !worst || item.used / item.limit > worst.used / worst.limit ? item : worst, null);
}

const scopeText: Record<BudgetScope, string> = { global: "global", provider: "do provedor", project: "do projeto", automation: "da automação" };
const periodText: Record<BudgetPeriod, string> = { daily: "diário", weekly: "semanal", monthly: "mensal" };
export const budgetName = ({ scope, period }: Pick<BudgetRule, "scope" | "period">) => `orçamento ${periodText[period]} ${scopeText[scope]}`;

/** Why this call may not be sent, or null. The text has no name nor id of a project. */
export function budgetRefusal(budgets: readonly BudgetStatus[], call: BudgetCall, blockPercent: number): string | null {
  const worst = tightestBudget(budgets.filter((item) => item.state === "blocked" && budgetApplies(item, call)));
  if (!worst) return null;
  return `Bloqueado pelo ${budgetName(worst)}${worst.scope === "provider" ? ` (${worst.target})` : ""}: ${worst.used.toLocaleString("pt-BR")} de ${worst.limit.toLocaleString("pt-BR")} tokens, ` +
    `com bloqueio em ${blockPercent}%. Nada foi enviado. Aguarde a renovação em ${new Date(worst.renewsAt).toLocaleString("pt-BR")} ou revise em Orquestração, Orçamentos.`;
}

const addTokens = (left: number | null, right: number | null) => left === null ? right : right === null ? left : left + right;
export const emptyLocalUsage = (): ProviderLocalUsage => {
  const none = () => ({ tokens: null, calls: 0, withoutTotal: 0, apiTokens: null });
  return { daily: none(), weekly: none(), monthly: none(), total: none() };
};

export function localUsageByProvider(rows: readonly BudgetUsageRow[]): Map<string, ProviderLocalUsage> {
  const result = new Map<string, ProviderLocalUsage>();
  for (const { provider, api, figures } of rows) {
    if (provider === null) continue;
    const usage = result.get(provider) ?? emptyLocalUsage();
    result.set(provider, usage);
    for (const period of [...budgetPeriods, "total"] as const) {
      const [target, own] = [usage[period], figures[period]];
      target.tokens = addTokens(target.tokens, own.tokens);
      target.calls += own.calls;
      target.withoutTotal += own.withoutTotal;
      if (api) target.apiTokens = addTokens(target.apiTokens, own.tokens);
    }
  }
  return result;
}

const invalid = (message: string) => Object.assign(new Error(message), { statusCode: 400 });
function fields(value: unknown, names: readonly string[]): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value) || Object.keys(value).length !== names.length || names.some((name) => !Object.hasOwn(value, name))) {
    throw invalid("Configuração de orçamento inválida.");
  }
  return value as Record<string, unknown>;
}

/** Complete settings only: an omitted field is refused instead of silently returning to its default. */
export function parseBudgetSettings(input: unknown): BudgetSettings {
  const { alerts, blockPercent, rules } = fields(input, ["alerts", "blockPercent", "rules"]);
  const isPercent = (value: unknown): value is number => typeof value === "number" && Number.isInteger(value) && value >= 1 && value <= 100;
  if (!Array.isArray(alerts) || alerts.length !== 2 || !isPercent(blockPercent)) throw invalid("Informe dois alertas e um bloqueio, em percentuais inteiros de 1 a 100.");
  const [first, second] = alerts as unknown[];
  if (!isPercent(first) || !isPercent(second) || first >= second || second > blockPercent) throw invalid("Os alertas devem ser crescentes e não podem passar do bloqueio.");
  if (!Array.isArray(rules) || rules.length > maxBudgetRules) throw invalid(`Informe até ${maxBudgetRules} orçamentos.`);
  const seen = new Set<string>();
  return { alerts: [first, second], blockPercent, rules: rules.map((item: unknown): BudgetRule => {
    const { scope, target, period, limit } = fields(item, ["scope", "target", "period", "limit"]);
    if (!budgetScopes.includes(scope as BudgetScope) || !budgetPeriods.includes(period as BudgetPeriod)) throw invalid("Escolha um escopo e um período válidos.");
    if (scope === "global" ? target !== null : typeof target !== "string" || !target || target.length > 200) throw invalid("Escolha a que o orçamento se aplica.");
    if (typeof limit !== "number" || !Number.isSafeInteger(limit) || limit <= 0) throw invalid("O limite deve ser um número inteiro positivo de tokens.");
    const key = JSON.stringify([scope, target, period]);
    if (seen.has(key)) throw invalid("Já existe um orçamento com o mesmo escopo e período.");
    seen.add(key);
    return { scope: scope as BudgetScope, target: target as string | null, period: period as BudgetPeriod, limit };
  }) };
}
