import { useEffect, useState } from "react";
import type { AgentProfile, ControlRoomClient, OperationChoice, ProviderStatus, Purpose, PurposeChoice, PurposeScopes, TaskPurpose } from "./contracts.js";

export const taskPurposes: Record<TaskPurpose, string> = {
  implementation: "Implementação", review: "Revisão", planning: "Planejamento",
  research: "Pesquisa", testing: "Testes", documentation: "Documentação",
};
export const purposes: Record<Purpose, string> = {
  conversation: "Conversa no Code", ...taskPurposes, editor: "Edição com IA", commit: "Mensagem de commit",
};
export function isTaskPurpose(value: unknown): value is TaskPurpose {
  return typeof value === "string" && Object.hasOwn(taskPurposes, value);
}
export function supportsPurpose(item: ProviderStatus, purpose: Purpose) {
  if (!item.preferences.enabled) return false;
  if (isTaskPurpose(purpose)) return item.roles.implementer && (!item.supportedTasks || item.supportedTasks.includes(purpose));
  if (!item.supportsToolDenial || (item.supportedTasks && !item.supportedTasks.includes("planning"))) return false;
  return purpose !== "conversation" || item.provider === "claude";
}
export function describeChoice(choice: PurposeChoice | undefined, providers: ProviderStatus[], fallback = "Automático") {
  if (!choice || choice.provider === "auto") return fallback;
  const item = providers.find((p) => p.provider === choice.provider);
  return (item?.label ?? choice.provider) + " · " + (choice.model ?? item?.preferences.defaultModel ?? "modelo padrão");
}
export function effectiveLabel(scopes: PurposeScopes | undefined, purpose: Purpose, providers: ProviderStatus[], fallback = "Automático") {
  const choice = scopes?.project[purpose] ?? scopes?.global[purpose];
  const origin = scopes?.project[purpose] ? "Projeto" : scopes?.global[purpose] ? "Global" : "Padrão";
  return origin + " · " + describeChoice(choice, providers, fallback);
}
export function taskDefaultLabel(kind: string | undefined, providers: ProviderStatus[], profile: AgentProfile | undefined, defaults: ReturnType<typeof usePurposeDefaults>) {
  if (profile?.provider && providers.some((item) => item.provider === profile.provider)) {
    return "Agente " + profile.name + " · " + describeChoice({ provider: profile.provider, model: profile.model }, providers);
  }
  if (!kind || kind === "auto") return "Padrão definido após classificar a tarefa";
  if (!isTaskPurpose(kind)) return "Roteamento automático";
  return defaults?.error ?? effectiveLabel(defaults?.data, kind, providers);
}
export function operationChoice(provider: string, model?: string | null): OperationChoice {
  return !provider ? {} : provider === "auto" || !model?.trim() ? { provider } : { provider, model: model.trim() };
}
export function usePurposeDefaults(client: ControlRoomClient | undefined, projectId?: string) {
  const [state, setState] = useState<{ key: string | undefined; data?: PurposeScopes; error?: string }>();
  useEffect(() => {
    if (!client?.getPurposeDefaults) return;
    let alive = true;
    void client.getPurposeDefaults(projectId).then((data) => { if (alive) setState({ key: projectId, data }); },
      () => { if (alive) setState({ key: projectId, error: "Padrões indisponíveis. O servidor resolverá a escolha ao executar." }); });
    return () => { alive = false; };
  }, [client, projectId]);
  return state?.key === projectId ? state : undefined;
}
