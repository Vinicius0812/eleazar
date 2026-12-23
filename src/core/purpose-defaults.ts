import { isProviderName } from "./contracts.js";
import type { ProviderRegistry } from "./provider-registry.js";

export const purposes = ["conversation", "implementation", "review", "planning", "research", "testing", "documentation", "editor", "commit"] as const;
export type Purpose = typeof purposes[number];
export interface PurposeChoice { provider: string; model: string | null; }
export type PurposeDefaults = Partial<Record<Purpose, PurposeChoice>>;

interface DefaultsReader { getPurposeDefaults(projectId: string | null): PurposeDefaults; }

/** A choice is atomic. An inherited model never follows a different provider. */
export function resolvePurpose(store: DefaultsReader, projectId: string | null, purpose: Purpose, explicit?: PurposeChoice) {
  return explicit ?? (projectId ? store.getPurposeDefaults(projectId)[purpose] : undefined) ?? store.getPurposeDefaults(null)[purpose];
}

export function purposeChoice(provider: unknown, model: unknown): PurposeChoice | undefined {
  if (provider === undefined && model === undefined) return undefined;
  if (typeof provider !== "string" || (provider !== "auto" && !isProviderName(provider))) throw new Error("Selecione um provedor válido para o modelo.");
  if (model === undefined || model === null) return { provider, model: null };
  if (provider === "auto") throw new Error("O Automático não aceita modelo fixo. Selecione um provedor.");
  if (typeof model !== "string" || !model || model.trim() !== model || model.length > 160 || /[\x00-\x1f\x7f]/.test(model)) throw new Error("Modelo inválido.");
  return { provider, model };
}

export function validatePurposeChoice(purpose: Purpose, choice: PurposeChoice, registry?: ProviderRegistry): void {
  if (choice.provider === "auto") return;
  const entry = registry?.get(choice.provider);
  if (!entry || !registry?.preferences(choice.provider).enabled) throw new Error("Provedor não registrado ou desabilitado.");
  const { adapter, descriptor } = entry;
  if (choice.model && descriptor.transport !== "acp") throw new Error("Modelo explícito exige provedor ACP.");
  if (purpose === "conversation" && choice.provider !== "claude") throw new Error("O Code exige Claude ou Automático.");
  if (purpose === "editor" || purpose === "commit" || purpose === "conversation") {
    if (!descriptor.supportsToolDenial || !adapter.supportedTasks.has("planning")) throw new Error("Esta finalidade exige sessões sem ferramentas.");
  } else if (!descriptor.roles.implementer || !adapter.supportedTasks.has(purpose)) {
    throw new Error("O provedor não executa essa finalidade.");
  }
}

export function parsePurposeDefaults(input: unknown, registry?: ProviderRegistry): PurposeDefaults {
  if (!input || typeof input !== "object" || Array.isArray(input)) throw new Error("Informe o objeto defaults.");
  const result: PurposeDefaults = {};
  for (const [key, entry] of Object.entries(input)) {
    const purpose = purposes.find((item) => item === key);
    if (!purpose || !entry || typeof entry !== "object" || Array.isArray(entry) ||
      Object.keys(entry).length !== 2 || !Object.hasOwn(entry, "provider") || !Object.hasOwn(entry, "model")) {
      throw new Error("Finalidade ou configuração inválida.");
    }
    const choice = purposeChoice(entry.provider, entry.model)!;
    validatePurposeChoice(purpose, choice, registry);
    result[purpose] = choice;
  }
  return result;
}
