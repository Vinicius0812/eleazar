import { parseSchedule, type AutomationSchedule } from "./automation-schedule.js";
import type { ProviderName, TokenUsage } from "./contracts.js";
import { purposeChoice } from "./purpose-defaults.js";

export interface AutomationLimits {
  /** Runs that may consume quota per day, in the time zone of the schedule. Manual runs count too. */
  maxRunsPerDay: number;
  maxConsecutiveFailures: number;
  /** Every account window must still have at least this much left. */
  minQuotaPercent: number;
  permissionTimeoutMinutes: number;
  /** Explicit consent to run on a provider that does not report its account quota. */
  allowUnverifiedQuota: boolean;
}
export const defaultAutomationLimits: AutomationLimits = {
  maxRunsPerDay: 5, maxConsecutiveFailures: 3, minQuotaPercent: 15, permissionTimeoutMinutes: 5, allowUnverifiedQuota: false
};

/** What the operator writes. Every run is a read-only analysis: there is no field to loosen that. */
export interface AutomationDefinition {
  name: string;
  description: string;
  projectId: string;
  directoryId: string;
  prompt: string;
  provider: ProviderName | "auto";
  /** Null uses the provider's default model. */
  model: string | null;
  /** Asks for a smaller context, without the agent's optional features. Only for a provider that offers it, never `auto`. */
  lean: boolean;
  schedule: AutomationSchedule;
  limits: AutomationLimits;
}

/** `disabled`: never activated, or a single run that was already used. `paused`: by the operator or after repeated failures. */
export type AutomationStatus = "disabled" | "active" | "paused";
export interface AutomationState {
  status: AutomationStatus;
  statusReason: string | null;
  nextRunAt: string | null;
  consecutiveFailures: number;
}
export interface Automation extends AutomationDefinition, AutomationState {
  id: string;
  /** Changes with each edit, never with a run. */
  revision: number;
  createdAt: string;
  updatedAt: string;
}

/**
 * `skipped`: refused before consuming anything. `missed`: the time passed with the host closed, asleep or in maintenance.
 * `interrupted`: the host ended during the run; it does not count as a failure.
 */
export type AutomationRunStatus = "dispatching" | "running" | "completed" | "failed" | "cancelled" | "interrupted" | "skipped" | "missed";
export type AutomationReasonCode = "overlap" | "daily_limit" | "quota" | "quota_unverified" | "permission_expired" | "missed" | "paused";

export interface AutomationQuota {
  provider: ProviderName;
  /** False when the account windows could not be read. */
  verified: boolean;
  windows: QuotaWindow[];
  budgetUsedPercent: number | null;
}
export interface AutomationRun {
  id: string;
  automationId: string;
  trigger: "schedule" | "manual";
  /** Null for a manual run. For `missed`, the first time that passed. */
  scheduledAt: string | null;
  /** How many times a `missed` record stands for; zero otherwise. */
  missedCount: number;
  status: AutomationRunStatus;
  reasonCode: AutomationReasonCode | null;
  reason: string | null;
  taskId: string | null;
  executionId: string | null;
  provider: ProviderName | null;
  model: string | null;
  usage: TokenUsage | null;
  quota: AutomationQuota | null;
  createdAt: string;
  finishedAt: string | null;
}
export type AutomationRunPatch = Partial<Omit<AutomationRun, "id" | "automationId" | "trigger" | "scheduledAt" | "missedCount" | "createdAt">>;
export interface AutomationView extends Automation { lastRun: AutomationRun | null }

export interface AutomationStore {
  create(automation: Automation): void;
  get(id: string): Automation | null;
  list(projectId?: string): Automation[];
  /** Saves an edit made over `expectedRevision`; false when another edit came first. */
  save(automation: Automation, expectedRevision: number): boolean;
  setState(id: string, state: AutomationState, at: string): void;
  /** Records runs and moves the schedule in one transaction. Returns the ids recorded: a time already on record is ignored. */
  claim(id: string, state: AutomationState | null, runs: readonly AutomationRun[], at: string): string[];
  updateRun(id: string, patch: AutomationRunPatch): void;
  getRun(id: string): AutomationRun | null;
  listRuns(automationId: string, limit: number, before?: string): AutomationRun[];
  listOpenRuns(automationId?: string): AutomationRun[];
  /** Runs since this instant that consumed or may have consumed quota. */
  countRuns(automationId: string, since: string): number;
  ownsTask(taskId: string): boolean;
}

export interface QuotaWindow { name: string; usedPercent: number; resetAt: string | null; durationMinutes: number | null }
/** `windows` is null when the provider does not report its account, or the answer could not be fully understood. */
export interface ProviderQuotaReading {
  windows: QuotaWindow[] | null;
  budgetUsedPercent: number | null;
  /** What `budgetUsedPercent` measures, when it is not the daily budget of the provider card. */
  budgetName?: string;
}

/** Decides whether an unattended run may consume. Any doubt refuses, unless the operator allowed an unverified quota. */
export function assessQuota(label: string, { windows, budgetUsedPercent, budgetName = "orçamento diário" }: ProviderQuotaReading, limits: AutomationLimits): { code: "quota" | "quota_unverified"; reason: string } | null {
  const measured = [...(windows ?? []), ...(budgetUsedPercent === null ? [] : [{ name: budgetName, usedPercent: budgetUsedPercent }])];
  const short = measured.filter(({ usedPercent }) => !(100 - usedPercent >= limits.minQuotaPercent));
  if (short.length) {
    return { code: "quota", reason: `${label}: reserva mínima de ${limits.minQuotaPercent}% atingida (${short.map(({ name, usedPercent }) =>
      `${name}: ${Math.max(0, Math.round(100 - usedPercent))}% livre`).join("; ")}).` };
  }
  if (!windows?.length && !limits.allowUnverifiedQuota) {
    return { code: "quota_unverified", reason: `${label}: a cota da conta não pôde ser confirmada. Nada foi consumido.` };
  }
  return null;
}

const definitionKeys = ["name", "description", "projectId", "directoryId", "prompt", "provider", "model", "lean", "schedule", "limits"];
const isRecord = (value: unknown): value is Record<string, unknown> => Boolean(value) && typeof value === "object" && !Array.isArray(value);

/**
 * A new definition, or an edit over `current`. Unknown fields are refused, so an Area, an edit policy or a coordination
 * can never be asked for and silently ignored.
 */
export function parseAutomation(input: unknown, current?: AutomationDefinition): AutomationDefinition {
  if (!isRecord(input)) throw new Error("Informe os dados da automação.");
  const unknown = Object.keys(input).find((key) => !definitionKeys.includes(key));
  if (unknown) throw new Error(`Campo não aceito em automações: ${unknown}. Elas fazem somente análise em modo restrito.`);
  if (current && input.projectId !== undefined && input.projectId !== current.projectId) throw new Error("O projeto da automação não pode mudar. Crie outra automação.");
  const text = (key: "name" | "description" | "projectId" | "directoryId" | "prompt", max: number, optional = false): string => {
    const value = Object.hasOwn(input, key) ? input[key] : current?.[key] ?? (optional ? "" : undefined);
    if (typeof value !== "string" || value.trim().length > max || (!optional && !value.trim())) throw new Error(`Campo inválido: ${key} (até ${max} caracteres).`);
    return value.trim();
  };
  // The model and the smaller context never follow a change of provider.
  const provider = input.provider ?? current?.provider;
  const sameProvider = input.provider === undefined || input.provider === current?.provider;
  const model = Object.hasOwn(input, "model") ? input.model : sameProvider ? current?.model : null;
  const choice = purposeChoice(provider, model);
  if (!choice) throw new Error("Selecione um provedor ou o Automático.");
  const lean = Object.hasOwn(input, "lean") ? input.lean : sameProvider && current?.lean === true;
  if (typeof lean !== "boolean") throw new Error("Campo inválido: lean deve ser verdadeiro ou falso.");
  return {
    name: text("name", 100), description: text("description", 1_000, true), projectId: text("projectId", 200), directoryId: text("directoryId", 200),
    prompt: text("prompt", 20_000), provider: choice.provider, model: choice.model, lean,
    schedule: input.schedule === undefined && current ? current.schedule : parseSchedule(input.schedule),
    limits: parseLimits(input.limits, current?.limits ?? defaultAutomationLimits)
  };
}

function parseLimits(input: unknown, base: AutomationLimits): AutomationLimits {
  if (input === undefined) return { ...base };
  if (!isRecord(input) || Object.keys(input).some((key) => !Object.hasOwn(defaultAutomationLimits, key))) throw new Error("Limites da automação inválidos.");
  const integer = (key: Exclude<keyof AutomationLimits, "allowUnverifiedQuota">, min: number, max: number): number => {
    const value = Object.hasOwn(input, key) ? input[key] : base[key];
    if (typeof value !== "number" || !Number.isInteger(value) || value < min || value > max) throw new Error(`Limite inválido: ${key} deve ser um inteiro entre ${min} e ${max}.`);
    return value;
  };
  const allowUnverifiedQuota = Object.hasOwn(input, "allowUnverifiedQuota") ? input.allowUnverifiedQuota : base.allowUnverifiedQuota;
  if (typeof allowUnverifiedQuota !== "boolean") throw new Error("Limite inválido: allowUnverifiedQuota deve ser verdadeiro ou falso.");
  return { maxRunsPerDay: integer("maxRunsPerDay", 1, 100), maxConsecutiveFailures: integer("maxConsecutiveFailures", 1, 20),
    minQuotaPercent: integer("minQuotaPercent", 0, 95), permissionTimeoutMinutes: integer("permissionTimeoutMinutes", 1, 60), allowUnverifiedQuota };
}
