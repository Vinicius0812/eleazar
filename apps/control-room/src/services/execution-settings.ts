import { useEffect, useState } from "react";
import { resolveExecutionSettings, restrictedConflict, thoughtLevelFor } from "../../../../src/core/execution-settings.js";
import type { ControlRoomClient, ExecutionCapability, ExecutionMode, ExecutionSettings, ExecutionSettingsView, ProviderExecutionCapabilities } from "./contracts.js";

export { resolveExecutionSettings, restrictedConflict };

export const modeNames: Record<ExecutionMode, string> = { standard: "Padrão", restricted: "Restrito" };
export const stateNames: Record<ExecutionCapability["state"], string> = { available: "Disponível", unavailable: "Indisponível", unknown: "Desconhecido" };

export function levelName(capabilities: ProviderExecutionCapabilities | undefined, level: string | null): string {
  if (level === null) return "Padrão do provedor";
  return capabilities?.thoughtLevel.options.find((item) => item.id === level)?.name ?? level;
}

/** What limits the agent in a restricted turn. The three policies do not give the same guarantee. */
export function restrictedPolicyText({ restricted }: ProviderExecutionCapabilities): string {
  if (restricted.kind === "read_tools") return "O Eleazar deixa só leitura e busca de arquivos.";
  return restricted.kind === "agent_mode" ? `Usa o modo ${restricted.mode} do próprio agente. As ferramentas continuam existindo.` : "";
}

/** Two choices are the same whatever the order the providers were picked in. */
export function sameSettings(a: ExecutionSettings, b: ExecutionSettings): boolean {
  const key = ({ mode, thoughtLevels }: ExecutionSettings) =>
    JSON.stringify([mode ?? null, Object.entries(thoughtLevels ?? {}).sort(([left], [right]) => left < right ? -1 : 1)]);
  return key(a) === key(b);
}

export function useExecutionSettings(client?: ControlRoomClient, projectId?: string) {
  const [state, setState] = useState<{ id: string; data?: ExecutionSettingsView; error?: string }>();
  useEffect(() => {
    if (!projectId || !client?.getExecutionSettings) { setState(undefined); return; }
    let active = true;
    client.getExecutionSettings(projectId).then((data) => { if (active) setState({ id: projectId, data }); },
      () => { if (active) setState({ id: projectId, error: "Não foi possível consultar o modo de execução. O servidor vai conferir ao iniciar." }); });
    return () => { active = false; };
  }, [client, projectId]);
  return state?.id === projectId ? state : undefined;
}

/** Why a run would be refused. Only what is known for sure blocks here; the host decides again. */
export function executionConflict(view: ExecutionSettingsView | undefined, provider: string | undefined, scope: { area: boolean; autonomy: boolean }): string {
  if (view?.effective.mode !== "restricted") return "";
  const refused = restrictedConflict(scope);
  if (refused) return refused;
  if (provider && provider !== "auto") {
    const chosen = view.providers.find((item) => item.provider === provider);
    return chosen?.restricted.state === "unavailable" ? `${chosen.label} não executa em modo restrito. ${chosen.restricted.reason ?? ""}`.trim() : "";
  }
  return view.providers.length > 0 && view.providers.every((item) => item.restricted.state === "unavailable")
    ? "Nenhum provedor oferece o modo restrito exigido nas configurações de execução." : "";
}

/** The saved choices that apply to the next run, or an empty string when everything is at the default. */
export function executionSummary(view: ExecutionSettingsView | undefined, provider: string | undefined): string {
  if (!view) return "";
  const parts = view.effective.mode === "restricted" ? ["Modo restrito: o agente não recebe nenhuma permissão."] : [];
  const listed = provider && provider !== "auto" ? view.providers.filter((item) => item.provider === provider) : view.providers;
  const levels = listed.flatMap((item) => {
    const level = thoughtLevelFor(view.effective, item.provider);
    return level ? [`${item.label}, ${levelName(item, level)}`] : [];
  });
  if (levels.length) parts.push(`Nível de raciocínio: ${levels.join("; ")}.`);
  return parts.join(" ");
}
