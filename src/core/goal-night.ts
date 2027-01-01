import { localDate, resolveWallTime } from "./automation-schedule.js";
import type { ProviderName, ProviderQuotaSignal } from "./contracts.js";
import type { GoalApproval } from "./goal-approval-types.js";
import type { GoalStep } from "./goal-plan-types.js";
import type { GoalRun, GoalStepAttempt } from "./goal-run-types.js";
import type { GoalDefinition } from "./goal-types.js";

/** Pure rules of the "night" profile. They only restrict, and the clock comes from the caller. No Node imports here. */

export const goalNightTimeZone = "America/Sao_Paulo";
/** Only an explicit human approval turns it on. Until then every start needs the confirmation that someone is following it. */
export const goalUnattendedAvailable: boolean = false;
/** The turn is interrupted before the cutoff, so that its process has already ended by then. */
const teardownMs = 30_000;
const dayMs = 86_400_000;

export interface GoalNightSettings {
  /** From here on no other step is sent. Wall-clock times of `goalNightTimeZone`, as HH:MM. */
  prepareAt: string;
  /** From here on no action, sending or verification begins. */
  lastOperationAt: string;
  /** Nothing keeps running. Never after 06:00. */
  cutoffAt: string;
  /** What must be left of the allowance before each sending. Never below 15. */
  minReservePercent: number;
  /** Sendings of one step. Never above 3. */
  maxAttempts: number;
  /** Tried first by the automatic choice. The others remain as a fallback, with the same requirements. */
  preferredProvider: ProviderName | null;
}
export type GoalNightChoice = { [Key in keyof GoalNightSettings]?: GoalNightSettings[Key] | undefined };
export const defaultGoalNight: Readonly<GoalNightSettings> = {
  prepareAt: "05:40", lastOperationAt: "05:50", cutoffAt: "06:00", minReservePercent: 15, maxAttempts: 3, preferredProvider: null
};

export function completeGoalNight(choice: GoalNightChoice = {}): GoalNightSettings {
  return {
    prepareAt: choice.prepareAt ?? defaultGoalNight.prepareAt, lastOperationAt: choice.lastOperationAt ?? defaultGoalNight.lastOperationAt,
    cutoffAt: choice.cutoffAt ?? defaultGoalNight.cutoffAt, minReservePercent: choice.minReservePercent ?? defaultGoalNight.minReservePercent,
    maxAttempts: choice.maxAttempts ?? defaultGoalNight.maxAttempts, preferredProvider: choice.preferredProvider ?? null
  };
}

/** Null in every other profile. */
export function goalNightSettings({ permissions }: Pick<GoalDefinition, "permissions">): GoalNightSettings | null {
  return permissions?.preset === "night" ? completeGoalNight(permissions.night) : null;
}

/** UTC instants. */
export interface GoalNightWindow { prepareAt: string; lastOperationAt: string; cutoffAt: string }
export type GoalNightPhase = "open" | "preparing" | "closing" | "over";

/** The first cutoff after the start of the run. It never moves, however long the run takes. */
export function goalNightWindow({ prepareAt, lastOperationAt, cutoffAt }: GoalNightSettings, startedAt: Date): GoalNightWindow {
  let date = localDate(startedAt, goalNightTimeZone);
  if (resolveWallTime(date, cutoffAt, goalNightTimeZone).getTime() <= startedAt.getTime()) {
    date = new Date(Date.parse(`${date}T00:00:00.000Z`) + dayMs).toISOString().slice(0, 10);
  }
  const at = (time: string) => resolveWallTime(date, time, goalNightTimeZone).toISOString();
  return { prepareAt: at(prepareAt), lastOperationAt: at(lastOperationAt), cutoffAt: at(cutoffAt) };
}

export function goalNightPhase({ prepareAt, lastOperationAt, cutoffAt }: GoalNightWindow, now: Date): GoalNightPhase {
  const at = now.getTime();
  return at >= Date.parse(cutoffAt) ? "over" : at >= Date.parse(lastOperationAt) ? "closing" : at >= Date.parse(prepareAt) ? "preparing" : "open";
}

/** When a turn still in progress is interrupted. */
export const goalNightInterruptAt = ({ cutoffAt }: GoalNightWindow): number => Date.parse(cutoffAt) - teardownMs;

/** Everything one run needs to respect. */
export interface GoalNight { settings: GoalNightSettings; window: GoalNightWindow }
export function goalNightOf(definition: Pick<GoalDefinition, "permissions">, run: Pick<GoalRun, "startedAt">): GoalNight | null {
  const settings = goalNightSettings(definition);
  return settings && { settings, window: goalNightWindow(settings, new Date(run.startedAt)) };
}

export const goalNightCutReason = ({ settings }: GoalNight): string => `A Madrugada terminou: corte das ${settings.cutoffAt} no horário de São Paulo.`;

/** Why nothing may begin anymore. */
export function goalNightClosedIssue({ settings, window }: GoalNight, now: Date): string | null {
  const phase = goalNightPhase(window, now);
  return phase === "closing" || phase === "over" ? `A Madrugada não começa novas operações depois das ${settings.lastOperationAt}, no horário de São Paulo.` : null;
}

/** Why the step cannot be sent. `attempts` of the same plan version. */
export function goalNightStepIssue(night: GoalNight, stepId: string, attempts: readonly GoalStepAttempt[], now: Date): string | null {
  const { settings, window } = night;
  if (goalNightPhase(window, now) !== "open") return `A Madrugada não envia outra etapa depois das ${settings.prepareAt}, no horário de São Paulo.`;
  const sent = attempts.filter((item) => item.stepId === stepId && item.state !== "not_sent").length;
  return sent >= settings.maxAttempts ? `A etapa ${stepId} chegou ao limite de ${settings.maxAttempts} tentativa(s) da Madrugada.` : null;
}

/** An allowance that cannot be read proves no reserve. A turn may still pass it: the providers only report at the end. */
export function goalNightReserveIssue({ minReservePercent }: GoalNightSettings, quota: ProviderQuotaSignal | null): string | null {
  if (!quota || quota.unconfirmed) return "A Madrugada exige uma cota ou um orçamento conhecido, e este agente não informa nenhum.";
  const used = Math.max(quota.usedPercent, ...(quota.windows ?? []).map(({ usedPercent }) => usedPercent));
  return quota.blocked || !(100 - used >= minReservePercent) ? `O agente está abaixo da reserva de ${minReservePercent}% da Madrugada.` : null;
}

export interface GoalNightSummary {
  runId: string;
  status: GoalRun["status"];
  reason: string | null;
  endedAt: string;
  steps: { completed: number; total: number };
  /** Of this run. */
  attempts: { sent: number; failed: number };
  /** Reported tokens. A floor while `complete` is false. */
  tokens: { reported: number; complete: boolean };
  approvals: { allowed: number; refused: number; unavailable: number };
}
export interface GoalNightView {
  settings: GoalNightSettings;
  window: GoalNightWindow;
  phase: GoalNightPhase;
  unattended: boolean;
  /** No provider confirms it to the host: only the reserve is checked, and no credit is ever requested. */
  extraCredits: "not_verified";
  /** Null while the run is open. Always rebuilt from the records, so a restart does not lose it. */
  summary: GoalNightSummary | null;
}

export function goalNightView(night: GoalNight, run: GoalRun, records: {
  steps: readonly GoalStep[]; attempts: readonly GoalStepAttempt[]; approvals: readonly GoalApproval[]; now: Date;
}): GoalNightView {
  const sent = records.attempts.filter(({ runId, state }) => runId === run.id && state !== "not_sent");
  const outcomes = records.approvals.filter(({ runId }) => runId === run.id).map(({ outcome }) => outcome);
  const allowed = outcomes.filter((outcome) => outcome === "allow_once").length;
  const unavailable = outcomes.filter((outcome) => outcome === "unavailable").length;
  return {
    ...night, phase: goalNightPhase(night.window, records.now), unattended: goalUnattendedAvailable, extraCredits: "not_verified",
    summary: run.endedAt === null ? null : {
      runId: run.id, status: run.status, reason: run.reason, endedAt: run.endedAt,
      steps: { completed: records.steps.filter(({ status }) => status === "completed").length, total: records.steps.length },
      attempts: { sent: sent.length, failed: sent.filter(({ state }) => state === "failed" || state === "interrupted").length },
      tokens: { reported: sent.reduce((sum, { tokens }) => sum + (tokens ?? 0), 0), complete: sent.every(({ tokens }) => tokens !== null) },
      approvals: { allowed, unavailable, refused: outcomes.length - allowed - unavailable }
    }
  };
}
