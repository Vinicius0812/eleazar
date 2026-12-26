import type { ProviderName, ProviderQuotaSignal, RouteDecision } from "../core/contracts.js";
import type { ProviderRegistry } from "../core/provider-registry.js";
import {
  routingAlgorithmVersion, routingCriteria,
  type RoutingCriterion, type RoutingEvidence, type RoutingParticipant, type RoutingRecord, type RoutingScope, type RoutingStore, type RoutingWeights
} from "../core/routing-intelligence-types.js";
import { rankRouting, routingSettings, type RoutingEntry } from "../core/routing-intelligence.js";

/** What the selector needs from the executor. */
export interface RoutingHost {
  quota(provider: ProviderName): ProviderQuotaSignal | null;
  /** Running and waiting executions against the simultaneous limit of the provider. */
  load(provider: ProviderName): { reserved: number; limit: number };
  /** Models the provider announces for this scope. It may open a session, but never sends a prompt. */
  models(provider: ProviderName): Promise<string[]>;
}

const criterionLabels: Record<RoutingCriterion, string> = { success: "sucesso", quality: "qualidade", usage: "consumo", duration: "duração", availability: "disponibilidade" };

/**
 * Chooses among the providers the router already accepted, using only what the local database recorded.
 * It never calls a model, and any doubt keeps the choice of the router.
 */
export class RoutingSelector {
  constructor(private readonly store: RoutingStore, private readonly registry: ProviderRegistry) {}

  /** `preview` also ranks under the manual strategy, whose executions do not need the comparison. */
  async decide(scope: RoutingScope, route: RouteDecision, host: RoutingHost, preview = false): Promise<RoutingRecord> {
    const { effective: settings, source } = routingSettings(this.store, scope.projectId);
    const now = new Date();
    const since = new Date(now.getTime() - settings.periodDays * 86_400_000).toISOString();
    const manual = settings.strategy === "manual";
    const compare = scope.kind !== "unknown" && (preview || !manual);
    const entries = compare ? await this.#entries(scope, route, host, settings.minSamples, since, now) : [];
    const { weights, participants } = rankRouting(settings, entries);
    const [winner, second] = participants.filter(({ score }) => score !== null);
    const base = { version: routingAlgorithmVersion, kind: scope.kind, settings, source, weights, since, participants };
    if (!manual && winner && second) {
      return { ...base, mode: "history", selected: { provider: winner.provider, model: winner.model }, reason: this.#explain(winner, second, weights) };
    }
    const why = manual ? "Estratégia manual: o histórico não escolhe."
      : scope.kind === "unknown" ? "A finalidade da tarefa não foi reconhecida, então não há execuções comparáveis."
      : `Amostra insuficiente: são necessárias ao menos duas combinações elegíveis de provedor e modelo com ${settings.minSamples} ${settings.minSamples === 1 ? "execução comparável" : "execuções comparáveis"} cada.`;
    return { ...base, mode: manual ? "manual" : "fallback", selected: route.selected ? { provider: route.selected, model: null } : null,
      reason: `${why} ${route.selected ? `Vale a afinidade: ${this.registry.label(route.selected)}.` : "Nenhum provedor está apto agora."}` };
  }

  async #entries(scope: RoutingScope, route: RouteDecision, host: RoutingHost, minSamples: number, since: string, now: Date): Promise<RoutingEntry[]> {
    type Group = Pick<RoutingEntry, "provider" | "model" | "exclusion"> & { evidence: RoutingEvidence[] };
    const groups = new Map<string, Group>();
    for (const item of this.store.listRoutingEvidence({ ...scope, since })) {
      const key = JSON.stringify([item.provider, item.model]);
      const group: Group = groups.get(key) ?? { provider: item.provider, model: item.model, evidence: [], exclusion: null };
      group.evidence.push(item);
      groups.set(key, group);
    }
    const all = [...groups.values()];
    for (const group of all) group.exclusion = this.#exclusion(group.provider, group.evidence.length, route, minSamples);
    const sampled = all.filter(({ exclusion }) => !exclusion);
    // With fewer than two there is nothing to compare, so no catalog is opened.
    if (sampled.length > 1) {
      const allowed = new Map(await Promise.all([...new Set(sampled.map(({ provider }) => provider))].map(async (provider) =>
        [provider, await this.#allowedModels(provider, scope, host)] as const)));
      for (const group of sampled) {
        const { models, note } = allowed.get(group.provider)!;
        if (!models.includes(group.model)) group.exclusion = { status: "ineligible", note };
      }
    }
    const today = this.store.tokensFinishedSince(new Date(now.getFullYear(), now.getMonth(), now.getDate()).toISOString());
    return all.map((group) => ({ ...group,
      affinity: route.candidates.find(({ provider }) => provider === group.provider)?.score ?? 0,
      capacity: { ...host.load(group.provider), quotaPercent: host.quota(group.provider)?.usedPercent ?? null,
        dailyTokenBudget: this.registry.preferences(group.provider).dailyTokenBudget ?? null, todayTokens: today.get(group.provider) ?? 0 } }));
  }

  #exclusion(provider: string, samples: number, route: RouteDecision, minSamples: number): RoutingEntry["exclusion"] {
    if (!route.candidates.some((candidate) => candidate.provider === provider && candidate.eligible)) {
      return { status: "ineligible", note: "Fora do Automático, indisponível, sem a capacidade exigida ou com cota esgotada." };
    }
    if (this.registry.get(provider)?.descriptor.transport !== "acp") return { status: "ineligible", note: "O provedor não permite escolher o modelo." };
    return samples < minSamples ? { status: "insufficient", note: `Amostra insuficiente: ${samples} de ${minSamples}.` } : null;
  }

  async #allowedModels(provider: string, scope: RoutingScope, host: RoutingHost): Promise<{ models: string[]; note: string }> {
    let models: string[];
    try { models = await host.models(provider); }
    catch { return { models: [], note: "Não foi possível consultar os modelos do provedor." }; }
    // Area turns do not use the saved default model.
    const saved = scope.areaId === null ? this.registry.preferences(provider).defaultModel : null;
    return saved && models.includes(saved) ? { models: [saved], note: "O provedor tem outro modelo padrão definido." }
      : { models, note: "O provedor não anuncia mais este modelo." };
  }

  #explain(winner: RoutingParticipant, second: RoutingParticipant, weights: RoutingWeights): string {
    const name = ({ provider, model }: RoutingParticipant) => `${this.registry.label(provider)} · ${model}`;
    const points = (value: number | null) => (value ?? 0).toLocaleString("pt-BR", { maximumFractionDigits: 2 });
    const gains = routingCriteria.map((criterion) => ({ criterion, gain: weights[criterion] * ((winner.indicators[criterion].score ?? 0) - (second.indicators[criterion].score ?? 0)) }))
      .filter(({ gain }) => gain > 0).sort((left, right) => right.gain - left.gain).slice(0, 2).map(({ criterion }) => criterionLabels[criterion]);
    const detail = winner.score === second.score ? "Empate resolvido por afinidade, amostra e nome, nesta ordem."
      : gains.length ? `Vantagem em ${gains.join(" e ")}.` : "A segunda opção perdeu pontos pela cota.";
    return `${name(winner)} teve a melhor nota do histórico: ${points(winner.score)} contra ${points(second.score)} de ${name(second)}. ${detail}`;
  }
}
