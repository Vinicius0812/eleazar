import { randomUUID } from "node:crypto";

import { z } from "zod";

import type { QuotaWindow } from "../core/automations.js";
import type { ProviderName, ProviderQuotaReader } from "../core/contracts.js";
import type { ProviderCredits } from "../core/control-room.js";
import { conflict } from "../core/errors.js";
import { goalNightSettings, goalUnattendedAvailable } from "../core/goal-night.js";
import type { GoalPlanRecord, GoalPlanStore } from "../core/goal-plan-types.js";
import { nextGoalAction } from "../core/goal-run.js";
import type { GoalRunStore } from "../core/goal-run-types.js";
import { goalLimitReached } from "../core/goal-state.js";
import type { Goal } from "../core/goal-types.js";
import { goalFields, invalid } from "../core/goal.js";
import { accountReading } from "../core/quota-windows.js";
import { quotaSpent } from "../core/router.js";
import type { LocalGoalControls } from "./goal-controls.js";
import { chosenByOperator } from "./goal-dispatcher.js";
import { reasonOf, type GoalExecutor } from "./goal-executor.js";
import type { GoalWorktrees } from "./goal-worktrees.js";
import type { LocalGoalService } from "./goals.js";

/** What the account itself answered just now, without a prompt. */
export interface AccountAvailability { windows: readonly QuotaWindow[] | null; credits: ProviderCredits | null }

const { version } = goalFields;
const grantSchema = z.strictObject({
  expectedRevision: version, planVersion: version, definitionVersion: version,
  confirmExternal: z.literal(true),
  /** Someone keeps following the goal: this is not a release to run alone. */
  confirmAttended: z.literal(true),
  confirmQuotaResume: z.literal(true),
  expiresAt: z.string().max(40).refine((value) => !Number.isNaN(Date.parse(value)))
});
/** Longest an authorization lasts. Past it, whoever follows the goal has to confirm again. */
const maxGrantMs = 6 * 3_600_000;
const recheckMs = 5 * 60_000;

export interface GoalQuotaResumeView {
  goalId: string;
  /** "resumed" and "ended" are final: going on again takes another authorization. */
  state: "none" | "waiting" | "resumed" | "ended";
  provider: ProviderName | null;
  expiresAt: string | null;
  nextCheckAt: string | null;
  reason: string | null;
  runId: string | null;
}
interface Grant { provider: ProviderName; revision: number; planVersion: number; definitionVersion: number; expiresAt: number; nextCheckAt: number }

export interface GoalQuotaResumeOptions {
  goals: Pick<LocalGoalService, "get">;
  store: Pick<GoalPlanStore, "getGoalPlan" | "goalPlanApproval">;
  runs: Pick<GoalRunStore, "listGoalStepAttempts">;
  executor: Pick<GoalExecutor, "hasActive">;
  controls: Pick<LocalGoalControls, "resume">;
  worktrees?: Pick<GoalWorktrees, "changes"> | undefined;
  /** Null when the provider does not report its account. A local budget is not a replacement. */
  availability: (provider: ProviderName) => Promise<AccountAvailability | null>;
  quota: ProviderQuotaReader;
  /** Why nothing may be sent now, such as a lost connection. The authorization goes on waiting. */
  sendIssue?: (() => string | null) | undefined;
  tickMs?: number;
  now?: () => Date;
}

/**
 * Resumes once a goal that stopped without quota, only with an authorization given beforehand for that exact state. It
 * lives in memory, so a restart drops it. Any doubt ends it: an uncertain send, extra credits, a change of the goal, a
 * suspension or a change of the clock. Reaching the limit again needs another authorization.
 */
export class GoalQuotaResume {
  readonly #grants = new Map<string, Grant>();
  readonly #last = new Map<string, GoalQuotaResumeView>();
  #timer: ReturnType<typeof setInterval> | undefined;
  #checking = false;
  #closed = false;
  constructor(private readonly options: GoalQuotaResumeOptions) {}

  view(goalId: string): GoalQuotaResumeView {
    this.options.goals.get(goalId);
    const grant = this.#grants.get(goalId);
    if (!grant) return this.#last.get(goalId) ?? { goalId, state: "none", provider: null, expiresAt: null, nextCheckAt: null, reason: null, runId: null };
    return { ...this.#final(goalId, grant, null), state: "waiting", nextCheckAt: new Date(grant.nextCheckAt).toISOString() };
  }

  /** Reads the account once. Nothing is sent here. */
  async grant(goalId: string, input: unknown): Promise<GoalQuotaResumeView> {
    const parsed = grantSchema.safeParse(input);
    if (!parsed.success) throw invalid("Autorização inválida", parsed.error.issues);
    const { expectedRevision: revision, planVersion, definitionVersion, expiresAt } = parsed.data;
    const goal = this.options.goals.get(goalId);
    const at = this.#now();
    const expiry = Date.parse(expiresAt);
    if (expiry <= at || expiry > at + maxGrantMs || expiry > Date.parse(goal.definition.limits.deadline)) {
      throw conflict("A autorização precisa terminar em até 6 horas e antes do prazo da meta.");
    }
    const record = this.options.store.getGoalPlan(goalId);
    const provider = record && onlyProvider(goal, record);
    if (!provider) throw conflict("A retomada após a cota exige o mesmo agente, escolhido por você, em todas as etapas que faltam.");
    const grant: Grant = { provider, revision, planVersion, definitionVersion, expiresAt: expiry, nextCheckAt: at };
    const refuse = (): void => {
      const issue = this.#closed ? "O Eleazar está encerrando." : this.#lost(goalId, grant);
      if (issue) throw conflict(issue);
    };
    refuse();
    const state = accountState(await this.#read(provider), this.#now());
    refuse();
    if (state.kind === "unknown") throw conflict("Este agente não informa a cota da conta, então a volta dela não pode ser confirmada. Retome manualmente.");
    if (state.kind === "credits") throw conflict(creditsReason);
    if (state.kind === "available") throw conflict("A conta tem cota agora. Retome a meta normalmente.");
    this.#schedule(grant, state.resetAt);
    this.#last.delete(goalId);
    this.#grants.set(goalId, grant);
    this.#watch();
    return this.view(goalId);
  }

  revoke(goalId: string, reason = "Autorização cancelada pelo operador."): GoalQuotaResumeView {
    const grant = this.#grants.get(goalId);
    if (grant) this.#end(goalId, grant, reason);
    return this.view(goalId);
  }
  revokeAll(reason: string): void {
    for (const [goalId, grant] of [...this.#grants]) this.#end(goalId, grant, reason);
  }
  close(): void {
    this.#closed = true;
    this.#grants.clear();
    this.#watch();
  }

  /** One pass over the authorizations. Never throws, and two passes never overlap. */
  async check(): Promise<void> {
    if (this.#checking || this.#closed) return;
    this.#checking = true;
    try {
      for (const [goalId, grant] of [...this.#grants]) {
        try { await this.#one(goalId, grant); }
        catch (error) { this.#end(goalId, grant, reasonOf(error)); }
      }
    } finally { this.#checking = false; }
  }

  async #one(goalId: string, grant: Grant): Promise<void> {
    if (!this.#valid(goalId, grant) || this.#now() < grant.nextCheckAt || this.#busy()) return;
    const state = accountState(await this.#read(grant.provider), this.#now());
    // Reading the account takes time: everything is looked at again.
    if (!this.#valid(goalId, grant)) return;
    if (state.kind === "credits") { this.#end(goalId, grant, creditsReason); return; }
    const signal = this.options.quota(grant.provider);
    if (state.kind !== "available" || quotaSpent(signal) || signal?.unconfirmed || this.#busy()) {
      this.#schedule(grant, state.kind === "exhausted" ? state.resetAt : null);
      return;
    }
    // Used up before the start, so nothing that happens from here on can repeat it.
    this.#grants.delete(goalId);
    this.#watch();
    const { revision: expectedRevision, planVersion, definitionVersion } = grant;
    const run = this.options.controls.resume(goalId, { requestId: randomUUID(), expectedRevision, planVersion, definitionVersion, confirmExternal: true, confirmResume: true });
    this.#last.set(goalId, { ...this.#final(goalId, grant, "A cota voltou e a meta foi retomada uma vez, como autorizado."), state: "resumed", runId: run.id });
  }

  /** False when the authorization is gone, also when this call ended it. */
  #valid(goalId: string, grant: Grant): boolean {
    if (this.#closed || this.#grants.get(goalId) !== grant) return false;
    const issue = this.#lost(goalId, grant);
    if (issue) this.#end(goalId, grant, issue);
    return issue === null;
  }

  /** Why the authorization does not apply to the goal as it is now. */
  #lost(goalId: string, { provider, revision, planVersion, definitionVersion, expiresAt }: Grant): string | null {
    const { goals, store, runs, worktrees } = this.options;
    const goal = goals.get(goalId);
    const now = new Date(this.#now());
    if (goal.status === "expired" || goalLimitReached(goal, now) === "deadline") return "O prazo da meta terminou. Ela não será retomada.";
    if (now.getTime() >= expiresAt) return "A autorização terminou antes de a cota voltar.";
    if (goal.status !== "paused" || goal.revision !== revision) return "A meta mudou ou não está pausada. Recarregue e autorize de novo.";
    if (goalNightSettings(goal.definition) && !goalUnattendedAvailable) return "A Madrugada não é retomada sozinha: a execução sem acompanhamento está desligada.";
    const record = store.getGoalPlan(goalId);
    const approval = store.goalPlanApproval(goalId);
    if (record?.plan.version !== planVersion || approval?.planVersion !== planVersion || approval.definitionVersion !== definitionVersion || goal.definitionVersion !== definitionVersion) {
      return "Esta versão do plano não está aprovada.";
    }
    if (onlyProvider(goal, record) !== provider) return "O agente das etapas mudou.";
    // Only a step that was proven not sent: anything answered, failed or uncertain needs the operator.
    if (nextGoalAction(record.plan.steps, runs.listGoalStepAttempts(goalId, planVersion)).action !== "send") return "A próxima ação da meta precisa de uma decisão sua.";
    return worktrees?.changes(goalId).length ? "A worktree mudou fora do Eleazar. Confira os arquivos e retome manualmente." : null;
  }

  #busy(): boolean { return this.options.executor.hasActive() || (this.options.sendIssue?.() ?? null) !== null; }
  #read(provider: ProviderName): Promise<AccountAvailability | null> { return this.options.availability(provider).catch(() => null); }
  #schedule(grant: Grant, resetAt: number | null): void { grant.nextCheckAt = Math.max(this.#now() + recheckMs, resetAt ?? 0); }
  #end(goalId: string, grant: Grant, reason: string): void {
    this.#last.set(goalId, this.#final(goalId, grant, reason));
    if (this.#grants.get(goalId) === grant) this.#grants.delete(goalId);
    this.#watch();
  }
  #final(goalId: string, { provider, expiresAt }: Grant, reason: string | null): GoalQuotaResumeView {
    return { goalId, state: "ended", provider, expiresAt: new Date(expiresAt).toISOString(), nextCheckAt: null, reason, runId: null };
  }
  #watch(): void {
    if (!this.#grants.size) {
      clearInterval(this.#timer);
      this.#timer = undefined;
    } else if (!this.#timer) {
      this.#timer = setInterval(() => { void this.check(); }, this.options.tickMs ?? 15_000);
      this.#timer.unref();
    }
  }
  #now(): number { return (this.options.now?.() ?? new Date()).getTime(); }
}

const creditsReason = "A conta pode usar créditos extras, ou não informou se usa. A meta não será retomada sozinha.";

type AccountState = { kind: "unknown" } | { kind: "credits" } | { kind: "available" } | { kind: "exhausted"; /** Latest known renewal of the exhausted windows. */ resetAt: number | null };
/** Only what the account just reported counts. A renewal time that passed is never taken as a balance. */
function accountState(reading: AccountAvailability | null, now: number): AccountState {
  if (!reading?.windows?.length) return { kind: "unknown" };
  if (!reading.credits || reading.credits.hasCredits || reading.credits.unlimited) return { kind: "credits" };
  const spent = accountReading(reading.windows, now).windows.filter(({ usedPercent }) => !(usedPercent < 100));
  if (!spent.length) return { kind: "available" };
  const resets = spent.flatMap(({ resetAt }) => resetAt === null ? [] : [Date.parse(resetAt)]);
  return { kind: "exhausted", resetAt: resets.length ? Math.max(...resets) : null };
}

/** The agent of every unfinished step, when there is a single one that nobody else can replace. */
function onlyProvider({ definition: { allowedProviders } }: Goal, { plan, review }: GoalPlanRecord): ProviderName | null {
  const sole = allowedProviders.length === 1 ? allowedProviders[0]! : null;
  const found = new Set(plan.steps.filter(({ status }) => status !== "completed").map((step) => chosenByOperator(step, review) ? step.suggested!.provider : sole));
  const [provider] = found;
  return found.size === 1 ? provider ?? null : null;
}
