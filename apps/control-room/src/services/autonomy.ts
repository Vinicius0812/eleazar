import { useEffect, useState } from "react";
import { isValidAutonomyPath, previewAreaPolicy, previewPolicy } from "../../../../src/core/autonomy-rules.js";
import type { AutonomyAction, AutonomyDecision, AutonomyPath, AutonomyScopes, ControlRoomClient, EffectiveAutonomy, ProviderStatus } from "./contracts.js";

export { previewAreaPolicy, previewPolicy };

export const profileNames = { supervised: "Supervisionado", automatic: "Automático", advanced: "Avançado" };
export const actionNames = { read: "Leitura", create: "Criação", edit: "Edição" };
export const decisions = { allow: "Permitir", ask: "Perguntar", deny: "Bloquear" };
export const pathNames = { "read-only": "Somente leitura", review: "Exigir revisão", deny: "Bloquear acesso" };
export const operations = Object.keys(actionNames) as AutonomyAction[];
export function pathError(paths: AutonomyPath[], index: number) {
  const path = paths[index]?.path ?? "";
  if (!path) return "Informe o caminho ou remova a linha.";
  if (path.length > 512) return "Use até 512 caracteres.";
  if (!isValidAutonomyPath(path)) return "Informe um caminho relativo válido, com barras /, sem curingas ou nomes reservados.";
  if (paths.slice(0, index).some((item) => item.path === path)) return "O caminho já está na lista.";
  return "";
}

export function ruleText(rules: EffectiveAutonomy["rules"], review = false) {
  return operations.map((action) => {
    const value: AutonomyDecision = review && action !== "read" && rules[action] === "allow" ? "ask" : rules[action];
    return actionNames[action] + " · " + decisions[value].toLowerCase();
  }).join("  /  ");
}

export function useAutonomy(client?: ControlRoomClient, projectId?: string, areaId?: string) {
  const [state, setState] = useState<{ id: string; data?: AutonomyScopes; error?: string }>();
  const id = JSON.stringify([projectId, areaId]);
  useEffect(() => {
    if (!projectId || !client?.getAutonomy) { setState(undefined); return; }
    let active = true;
    void client.getAutonomy(projectId, areaId).then((data) => { if (active) setState({ id, data }); },
      () => { if (active) setState({ id, error: "Não foi possível consultar a autonomia. O servidor verificará as permissões ao iniciar." }); });
    return () => { active = false; };
  }, [client, projectId, areaId]);
  return state?.id === id ? state : undefined;
}

export function autonomyConflict(providers: ProviderStatus[], provider: string | undefined, area = false, requireAutonomy = true) {
  if (provider && provider !== "auto") {
    const chosen = providers.find((item) => item.provider === provider);
    if (chosen && ((requireAutonomy && !chosen.supportsAutonomy) || (area && !chosen.areaExecution))) return chosen.label + " não oferece o controle exigido " + (requireAutonomy ? "pelo perfil" : "pela Área") + ". Escolha um provedor compatível.";
  } else if (providers.length && !providers.some((item) => (!requireAutonomy || item.supportsAutonomy) && (!area || item.areaExecution) && item.preferences.enabled && item.preferences.automatic && item.available && item.authenticated !== false)) {
    return "Não há provedor automático compatível disponível. Verifique os provedores em Configurações.";
  }
  return "";
}
