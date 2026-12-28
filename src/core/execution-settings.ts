import { isProviderName, supportsAreaExecution, type AnnouncedExecution, type ProviderName } from "./contracts.js";
import type { ProviderRegistration, ProviderRegistry } from "./provider-registry.js";

/** Advanced execution settings of ACP tasks. No Node APIs here: the interface previews the inheritance with the same code. */
export type ExecutionMode = "standard" | "restricted";

/**
 * Choices of one scope. An absent field or provider inherits; a `null` level is the explicit choice of the provider's
 * own level. Levels are kept by provider because each one announces its own ids.
 */
export interface ExecutionSettings {
  mode?: ExecutionMode;
  thoughtLevels?: Record<ProviderName, string | null>;
}

export interface EffectiveExecutionSettings {
  mode: ExecutionMode;
  modeOrigin: "project" | "global" | "default";
  /** Only providers with a choice in one of the scopes. */
  thoughtLevels: Record<ProviderName, { value: string | null; origin: "project" | "global" }>;
}

/** `unknown` means that no session told it yet; it is never shown as available. */
export type CapabilityState = "available" | "unavailable" | "unknown";
export interface ExecutionCapability { state: CapabilityState; reason: string | null }

export interface ProviderExecutionCapabilities {
  provider: ProviderName;
  label: string;
  enabled: boolean;
  /** When the last session without a prompt was opened; null when there is no result to rely on. */
  checkedAt: string | null;
  /** `read_tools`: Eleazar limits the tools. `agent_mode`: the agent's own mode, in which tools still exist. */
  restricted: ExecutionCapability & { kind: "read_tools" | "agent_mode" | null; mode: string | null };
  /** Levels of the default model. Another model may announce different ones. */
  thoughtLevel: ExecutionCapability & { options: Array<{ id: string; name: string }>; current: string | null; model: string | null };
  area: ExecutionCapability;
  group: ExecutionCapability;
}

export interface ExecutionSettingsView {
  global: ExecutionSettings;
  project: ExecutionSettings;
  effective: EffectiveExecutionSettings;
  /** An autonomy profile is in force in this scope; it cannot be combined with the restricted mode. */
  autonomyActive: boolean;
  providers: ProviderExecutionCapabilities[];
}

interface SettingsReader { getExecutionSettings(projectId: string | null): ExecutionSettings }

const isRecord = (value: unknown): value is Record<string, unknown> => Boolean(value) && typeof value === "object" && !Array.isArray(value);
const validLevel = (value: unknown): value is string =>
  typeof value === "string" && value.length > 0 && value.length <= 100 && value.trim() === value && !/[\x00-\x1f\x7f]/.test(value);

/** Strict on purpose: an unknown field could be a restriction this version does not apply. */
export function parseExecutionSettings(input: unknown): ExecutionSettings {
  if (!isRecord(input) || Object.keys(input).some((key) => key !== "mode" && key !== "thoughtLevels")) {
    throw new Error("Configurações de execução inválidas. Informe somente mode e thoughtLevels.");
  }
  const { mode, thoughtLevels } = input;
  if (mode !== undefined && mode !== "standard" && mode !== "restricted") throw new Error("Modo de execução inválido. Use standard ou restricted.");
  if (thoughtLevels !== undefined && !isRecord(thoughtLevels)) throw new Error("Informe os níveis de raciocínio por provedor.");
  const levels = Object.entries(thoughtLevels ?? {}).map(([provider, level]): [string, string | null] => {
    if (!isProviderName(provider) || (level !== null && !validLevel(level))) throw new Error("Provedor ou nível de raciocínio inválido.");
    return [provider, level];
  });
  return { ...(mode ? { mode } : {}), ...(levels.length ? { thoughtLevels: Object.fromEntries(levels) } : {}) };
}

/** A level only makes sense for an ACP provider of this host. One saved before the provider was removed may stay. */
export function assertKnownProviders(settings: ExecutionSettings, saved: ExecutionSettings, registry?: ProviderRegistry): void {
  for (const [provider, level] of Object.entries(settings.thoughtLevels ?? {})) {
    if (registry?.get(provider)?.descriptor.transport === "acp") continue;
    if (saved.thoughtLevels && Object.hasOwn(saved.thoughtLevels, provider) && saved.thoughtLevels[provider] === level) continue;
    throw new Error(`Nível de raciocínio exige um provedor ACP registrado: ${provider}.`);
  }
}

export function resolveExecutionSettings(global: ExecutionSettings, project: ExecutionSettings = {}): EffectiveExecutionSettings {
  const levels = (settings: ExecutionSettings, origin: "project" | "global") =>
    Object.entries(settings.thoughtLevels ?? {}).map(([provider, value]) => [provider, { value, origin }] as const);
  return {
    mode: project.mode ?? global.mode ?? "standard",
    modeOrigin: project.mode ? "project" : global.mode ? "global" : "default",
    thoughtLevels: Object.fromEntries([...levels(global, "global"), ...levels(project, "project")])
  };
}

export function executionSettings(store: SettingsReader, projectId: string | null) {
  const global = store.getExecutionSettings(null);
  const project = projectId === null ? {} : store.getExecutionSettings(projectId);
  return { global, project, effective: resolveExecutionSettings(global, project) };
}

/** The level to request from this provider; undefined keeps the provider's own. */
export function thoughtLevelFor(effective: EffectiveExecutionSettings, provider: ProviderName): string | undefined {
  return Object.hasOwn(effective.thoughtLevels, provider) ? effective.thoughtLevels[provider]!.value ?? undefined : undefined;
}

/** Why a restricted turn cannot run here at all. The restriction is never dropped to let the task run. */
export function restrictedConflict({ area, autonomy }: { area: boolean; autonomy: boolean }): string | null {
  if (area) return "O modo restrito não está disponível em Áreas, que usam uma política própria por arquivo. Escolha o modo padrão neste projeto para executar.";
  if (autonomy) return "O modo restrito não pode ser combinado com um perfil de autonomia. Remova o perfil ou escolha o modo padrão neste projeto.";
  return null;
}

/** What each provider can do, from its declared policy and from the last session opened. It never opens a session. */
export function executionCapabilities(registry: ProviderRegistry): ProviderExecutionCapabilities[] {
  return registry.list().map((registration) => ({
    provider: registration.descriptor.id, label: registration.descriptor.label,
    enabled: registry.preferences(registration.descriptor.id).enabled, ...capabilitiesOf(registration)
  }));
}

function capabilitiesOf({ descriptor, adapter }: ProviderRegistration): Omit<ProviderExecutionCapabilities, "provider" | "label" | "enabled"> {
  const unavailable = (reason: string): ExecutionCapability => ({ state: "unavailable", reason });
  const verification = adapter.lastVerification?.() ?? null;
  const announced: AnnouncedExecution | null = verification?.connected ? verification.execution ?? null : null;
  const unknown: ExecutionCapability = { state: "unknown", reason: !verification ? "Nenhuma sessão recente informou isto. Verifique a conexão para consultar."
    : !verification.connected ? "A última verificação de conexão falhou." : "A última verificação não chegou a abrir uma sessão." };
  const available: ExecutionCapability = { state: "available", reason: null };
  const { restrictedExecution: policy, groupChat } = descriptor;
  const acp = descriptor.transport === "acp";
  const noAcp = unavailable("O provedor não usa ACP neste host.");

  const restricted = !acp ? noAcp
    : !policy ? unavailable("Este provedor não oferece um modo restrito.")
    : policy.kind === "read_tools" ? available
    : !announced || announced.restrictedMode === null ? unknown
    : announced.restrictedMode ? available
    : unavailable(`A última sessão não anunciou o modo ${policy.mode}.`);
  const levels = announced?.thoughtLevel;
  const thoughtLevel = !acp ? noAcp : !announced ? unknown
    : levels?.options.length ? available : unavailable("A última sessão não anunciou níveis de raciocínio.");

  return {
    checkedAt: verification?.checkedAt ?? null,
    restricted: { ...restricted, kind: acp && policy ? policy.kind : null, mode: acp && policy?.kind === "agent_mode" ? policy.mode : null },
    thoughtLevel: { ...thoughtLevel, options: acp ? levels?.options ?? [] : [], current: acp ? levels?.current ?? null : null,
      model: verification?.defaultModel ?? null },
    area: supportsAreaExecution(descriptor) ? available : unavailable("O provedor não comprova uma sessão limitada aos arquivos da Área."),
    group: groupChat === "checked_on_open" ? { state: "unknown", reason: "Login, isolamento e modelos são conferidos ao abrir o grupo no Chat." }
      : unavailable(groupChat?.unavailable ?? "O provedor não tem uma sessão só de texto revisada para o grupo.")
  };
}
