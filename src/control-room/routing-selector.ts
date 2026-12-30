import type { ProviderName, ProviderQuotaSignal, RouteCandidate, RouteDecision } from "../core/contracts.js";
import { budgetPeriodBounds, type BudgetStatus } from "../core/consumption-budget.js";
import type { ProviderRegistry } from "../core/provider-registry.js";
import { estimateOption } from "../core/routing-estimate.js";
import {
  routingAlgorithmVersion, routingCriteria,
  type RoutingCandidate, type RoutingCriterion, type RoutingEstimateOption, type RoutingEvidence, type RoutingParticipant, type RoutingPreview, type RoutingRecord, type RoutingScope, type RoutingSettings, type RoutingStore, type RoutingWeights
} from "../core/routing-intelligence-types.js";
import { budgetReserved, rankRouting, routingSettings, type RoutingCapacity, type RoutingEntry } from "../core/routing-intelligence.js";

/** What the selector needs from the executor. */
export interface RoutingHost {
  quota(provider: ProviderName): ProviderQuotaSignal | null;
  /** Active local budgets that apply to this call, with the percentage that blocks. */
  budgets(provider: ProviderName): { blockPercent: number; items: BudgetStatus[] };
  /** Why Automatico cannot use this candidate now, or null. */
  blocked(candidate: RouteCandidate): string | null;
  /** Why nothing could start in this scope, or null. */
  suspension(route: RouteDecision): string | null;
  /** Running and waiting executions against the simultaneous limit of the provider. */
  load(provider: ProviderName): { reserved: number; limit: number };
  /** Models the provider announces for this scope. It may open a session, but never sends a prompt. `recorded`: those with history. */
  models(provider: ProviderName, recorded: readonly string[]): Promise<string[]>;
}
/** Null settings are the ones in force. Both sides of a comparison use the same instant. */
export interface RoutingHypothesis { settings: RoutingSettings | null; now: Date }

const criterionLabels: Record<RoutingCriterion, string> = { success: "sucesso", quality: "qualidade", usage: "consumo", duration: "duração", availability: "disponibilidade",
  cost: "custo", reset: "renovação da cota", affinity: "afinidade", rework: "retrabalho" };

/** Null when the time is unknown or already passed: an old reading says nothing about the next renewal. */
function timeUntil(at: string | null, now: Date): number | null {
  const left = at === null ? Number.NaN : Date.parse(at) - now.getTime();
  return left > 0 ? left : null;
}

const heldNote = "As execuções em andamento ou na fila devem usar o que resta do orçamento.";
const points = (value: number | null) => (value ?? 0).toLocaleString("pt-BR", { maximumFractionDigits: 2 });

/** `held`: eligible providers whose remaining budget is already taken by executions in progress. */
interface Choice { record: RoutingRecord; evidence: RoutingEvidence[]; held: ReadonlySet<string> }

/**
 * Chooses among the providers the router already accepted, using only what the local database recorded.
 * It never calls a model, and any doubt keeps the choice of the router.
 */
export class RoutingSelector {
  constructor(private readonly store: RoutingStore, private readonly registry: ProviderRegistry) {}

  async decide(scope: RoutingScope, route: RouteDecision, host: RoutingHost): Promise<RoutingRecord> {
    return (await this.#choose(scope, route, host, false)).record;
  }

  /** The same choice, with what is known about its cost before it runs. */
  async preview(scope: RoutingScope, route: RouteDecision, host: RoutingHost, hypothesis?: RoutingHypothesis): Promise<RoutingPreview> {
    const { record, evidence, held } = await this.#choose(scope, route, host, true, hypothesis);
    const { selected, participants, settings } = record;
    const suspended = host.suspension(route);
    const option = (provider: string, model: string | null, reasons: Array<string | null | undefined>): RoutingEstimateOption => estimateOption({ provider,
      // Area turns do not use the saved default model.
      model: model ?? (scope.areaId === null ? this.registry.preferences(provider).defaultModel : null), reasons: reasons.flatMap((reason) => reason ?? []) }, evidence, settings.minSamples);
    let recommended: RoutingEstimateOption | null = null;
    let alternative: RoutingEstimateOption | null = null;
    if (!suspended && selected) {
      const ranked = record.mode === "history" ? participants.filter(({ status }) => status === "compared") : [];
      const [winner, second] = ranked;
      recommended = option(selected.provider, selected.model, [record.reason, winner?.note]);
      const next = route.candidates.find(({ provider, eligible }) => eligible && provider !== selected.provider && !held.has(provider));
      if (winner && second) alternative = option(second.provider, second.model, [`Nota ${points(second.score)}, contra ${points(winner.score)} da recomendação.`, second.note]);
      else if (next) alternative = option(next.provider, null, ["Próximo provedor apto na ordem de afinidade."]);
    }
    return { ...record, estimate: { suspended, recommended, alternative, quotas: route.candidates.map((candidate) => {
      const { provider } = candidate;
      const quota = host.quota(provider);
      const known = quota?.unconfirmed ? null : quota;
      return { provider, usedPercent: known?.usedPercent ?? null, source: known?.source ?? null, resetAt: known?.resetAt ?? null, windows: quota?.windows ?? [],
        blocked: host.blocked(candidate) ?? (held.has(provider) ? heldNote : null) };
    }) } };
  }

  /** `preview` also ranks under the manual strategy, whose executions do not need the comparison. */
  async #choose(scope: RoutingScope, route: RouteDecision, host: RoutingHost, preview: boolean, hypothesis?: RoutingHypothesis): Promise<Choice> {
    const { effective: settings, source }: { effective: RoutingSettings; source: RoutingRecord["source"] } = hypothesis?.settings
      ? { effective: hypothesis.settings, source: "simulated" } : routingSettings(this.store, scope.projectId, scope.kind);
    const now = hypothesis?.now ?? new Date();
    const since = new Date(now.getTime() - settings.periodDays * 86_400_000).toISOString();
    const manual = settings.strategy === "manual";
    const compare = scope.kind !== "unknown" && (preview || !manual);
    const evidence = compare ? this.store.listRoutingEvidence({ ...scope, since }) : [];
    const { entries, held } = compare ? await this.#entries(scope, route, host, settings.minSamples, evidence, now) : { entries: [], held: new Set<string>() };
    const { weights, ignored, participants } = rankRouting(settings, entries);
    const [winner, second] = participants.filter(({ score }) => score !== null);
    const candidates = route.candidates.map((candidate): RoutingCandidate => {
      const { provider } = candidate;
      const quota = host.quota(provider);
      return { provider, affinity: candidate.score, blocked: host.blocked(candidate) ?? (held.has(provider) ? heldNote : null),
        usedPercent: quota?.unconfirmed ? null : quota?.usedPercent ?? null, ...host.load(provider) };
    });
    const base = { version: routingAlgorithmVersion, kind: scope.kind, settings, source, weights, ignored, since, participants, candidates };
    if (!manual && winner && second) {
      return { evidence, held, record: { ...base, mode: "history", selected: { provider: winner.provider, model: winner.model }, reason: this.#explain(winner, second, weights) } };
    }
    // Affinity also respects the reservations, but an estimate alone never stops the only provider left.
    const free = !manual && route.selected && held.has(route.selected) ? route.candidates.find(({ provider, eligible }) => eligible && !held.has(provider))?.provider : undefined;
    const selected = free ?? route.selected;
    const why = manual ? "Estratégia manual: o histórico não escolhe."
      : scope.kind === "unknown" ? "A finalidade da tarefa não foi reconhecida, então não há execuções comparáveis."
      : `Amostra insuficiente: são necessárias ao menos duas combinações elegíveis de provedor e modelo com ${settings.minSamples} ${settings.minSamples === 1 ? "execução comparável" : "execuções comparáveis"} cada.`;
    const passed = free ? `${this.registry.label(route.selected!)} ficou de fora: as execuções em andamento ou na fila devem usar o que resta do orçamento. ` : "";
    return { evidence, held, record: { ...base, mode: manual ? "manual" : "fallback", selected: selected ? { provider: selected, model: null } : null,
      reason: `${why} ${passed}${selected ? `Vale a afinidade: ${this.registry.label(selected)}.` : "Nenhum provedor está apto agora."}` } };
  }

  async #entries(scope: RoutingScope, route: RouteDecision, host: RoutingHost, minSamples: number, evidence: readonly RoutingEvidence[], now: Date): Promise<{ entries: RoutingEntry[]; held: Set<string> }> {
    type Group = Pick<RoutingEntry, "provider" | "model" | "exclusion"> & { evidence: RoutingEvidence[] };
    const groups = new Map<string, Group>();
    for (const item of evidence) {
      const key = JSON.stringify([item.provider, item.model]);
      const group: Group = groups.get(key) ?? { provider: item.provider, model: item.model, evidence: [], exclusion: null };
      group.evidence.push(item);
      groups.set(key, group);
    }
    const all = [...groups.values()];
    const today = this.store.tokensFinishedSince(new Date(now.getFullYear(), now.getMonth(), now.getDate()).toISOString());
    const budgetResetMs = timeUntil(budgetPeriodBounds("daily", now).renewsAt, now);
    const capacities = new Map([...new Set(all.map(({ provider }) => provider))].map((provider): [string, RoutingCapacity] => {
      const signal = host.quota(provider);
      const quota = signal?.unconfirmed ? null : signal;
      const { blockPercent, items } = host.budgets(provider);
      return [provider, { ...host.load(provider), quotaPercent: quota?.usedPercent ?? null, quotaResetMs: timeUntil(quota?.resetAt ?? null, now),
        dailyTokenBudget: this.registry.preferences(provider).dailyTokenBudget ?? null, budgetResetMs, todayTokens: today.get(provider) ?? 0,
        budgets: items.map(({ used, limit, renewsAt }) => ({ used, limit, blockAt: limit * blockPercent / 100, resetMs: timeUntil(renewsAt, now) })) }];
    }));
    // The reservations of a provider are of any model, so its whole sample says how much they should take.
    const held = new Set([...capacities].filter(([provider, capacity]) => budgetReserved(capacity, evidence.filter((item) => item.provider === provider))).map(([provider]) => provider));
    for (const group of all) {
      group.exclusion = this.#exclusion(group.provider, group.evidence.length, route, host, minSamples) ??
        (held.has(group.provider) ? { status: "ineligible", note: heldNote } : null);
    }
    const sampled = all.filter(({ exclusion }) => !exclusion);
    // With fewer than two there is nothing to compare, so no catalog is opened.
    if (sampled.length > 1) {
      const allowed = new Map(await Promise.all([...new Set(sampled.map(({ provider }) => provider))].map(async (provider) =>
        [provider, await this.#allowedModels(provider, scope, host, all.flatMap((group) => group.provider === provider ? [group.model] : []))] as const)));
      for (const group of sampled) {
        const { models, note } = allowed.get(group.provider)!;
        if (!models.includes(group.model)) group.exclusion = { status: "ineligible", note };
      }
    }
    return { held, entries: all.map((group) => {
      const declared = this.registry.get(group.provider)?.descriptor.affinity;
      return { ...group,
        affinity: route.candidates.find(({ provider }) => provider === group.provider)?.score ?? 0,
        declaredAffinity: declared?.[scope.kind] ?? declared?.unknown ?? null,
        capacity: capacities.get(group.provider)! };
    }) };
  }

  #exclusion(provider: string, samples: number, route: RouteDecision, host: RoutingHost, minSamples: number): RoutingEntry["exclusion"] {
    const candidate = route.candidates.find((item) => item.provider === provider);
    if (!candidate?.eligible) {
      return { status: "ineligible", note: (candidate && host.blocked(candidate)) ?? "Fora do Automático ou sem a capacidade exigida." };
    }
    if (this.registry.get(provider)?.descriptor.transport !== "acp") return { status: "ineligible", note: "O provedor não permite escolher o modelo." };
    return samples < minSamples ? { status: "insufficient", note: `Amostra insuficiente: ${samples} de ${minSamples}.` } : null;
  }

  async #allowedModels(provider: string, scope: RoutingScope, host: RoutingHost, recorded: readonly string[]): Promise<{ models: string[]; note: string }> {
    let models: string[];
    try { models = await host.models(provider, recorded); }
    catch { return { models: [], note: "Não foi possível consultar os modelos do provedor." }; }
    // Area turns do not use the saved default model.
    const saved = scope.areaId === null ? this.registry.preferences(provider).defaultModel : null;
    return saved && models.includes(saved) ? { models: [saved], note: "O provedor tem outro modelo padrão definido." }
      : { models, note: "O provedor não anuncia mais este modelo." };
  }

  #explain(winner: RoutingParticipant, second: RoutingParticipant, weights: RoutingWeights): string {
    const name = ({ provider, model }: RoutingParticipant) => `${this.registry.label(provider)} · ${model}`;
    const gains = routingCriteria.map((criterion) => ({ criterion, gain: weights[criterion] * ((winner.indicators[criterion].score ?? 0) - (second.indicators[criterion].score ?? 0)) }))
      .filter(({ gain }) => gain > 0).sort((left, right) => right.gain - left.gain).slice(0, 2).map(({ criterion }) => criterionLabels[criterion]);
    const detail = winner.score === second.score ? "Empate resolvido por afinidade, amostra e nome, nesta ordem."
      : gains.length ? `Vantagem em ${gains.join(" e ")}.` : "A segunda opção perdeu pontos pela cota.";
    return `${name(winner)} teve a melhor nota do histórico: ${points(winner.score)} contra ${points(second.score)} de ${name(second)}. ${detail}`;
  }
}
