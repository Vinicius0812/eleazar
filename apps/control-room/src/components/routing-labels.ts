import { providerLabel } from "./CoordinationReview.js";
import { routingCriteria } from "../../../../src/core/routing-intelligence-types.js";
import type { RoutingCriterion, RoutingParticipant, RoutingSettings, RoutingStrategy } from "../services/contracts.js";

export const criterionLabel: Record<RoutingCriterion, string> = { success: "Sucesso", quality: "Qualidade", usage: "Consumo", duration: "Duração", availability: "Disponibilidade",
  cost: "Custo", reset: "Renovação da cota", affinity: "Afinidade", rework: "Retrabalho" };
export const strategies: Record<RoutingStrategy, { label: string; description: string }> = {
  balanced: { label: "Equilibrada", description: "Usa os pesos base como estão" },
  economy: { label: "Econômica", description: "Triplica o peso do consumo e do custo" },
  performance: { label: "Qualidade máxima", description: "Aumenta sucesso (1,5×), qualidade (2×) e retrabalho (2×)" },
  speed: { label: "Velocidade", description: "Triplica o peso da duração" },
  quota: { label: "Preservação de cotas", description: "Quadruplica disponibilidade e renovação da cota" },
  custom: { label: "Personalizada", description: "Usa somente os pesos que você definir" },
  manual: { label: "Manual", description: "O histórico não escolhe; vale a afinidade" }
};
export const statusLabel: Record<RoutingParticipant["status"], string> = { compared: "Comparado", insufficient: "Amostra insuficiente", ineligible: "Não elegível" };

export const number = (value: number) => value.toLocaleString("pt-BR", { maximumFractionDigits: 2 });
export const participantName = ({ provider, model }: { provider: string; model: string | null }) => `${providerLabel(provider)} · ${model ?? "modelo padrão"}`;

/** The settings while they are typed. */
export type SettingsDraft = { strategy: RoutingStrategy; weights: Record<RoutingCriterion, string>; minSamples: string; periodDays: string };
export const draftOf = ({ strategy, weights, minSamples, periodDays }: RoutingSettings): SettingsDraft => ({ strategy, minSamples: String(minSamples), periodDays: String(periodDays),
  weights: Object.fromEntries(routingCriteria.map((criterion) => [criterion, String(weights[criterion] ?? 0)])) as SettingsDraft["weights"] });
export const settingsOf = ({ strategy, weights, minSamples, periodDays }: SettingsDraft): RoutingSettings => ({ strategy, minSamples: Number(minSamples), periodDays: Number(periodDays),
  weights: Object.fromEntries(routingCriteria.map((criterion) => [criterion, Number(weights[criterion])])) as RoutingSettings["weights"] });
