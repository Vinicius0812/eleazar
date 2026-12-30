import type { AgentHealth, ProviderName, ProviderQuotaReader, RouteCandidate, RouteDecision } from "../core/contracts.js";
import type { ProviderRegistry } from "../core/provider-registry.js";
import { quotaSpent } from "../core/router.js";
import type { RoutingAssumption, RoutingPreview, RoutingScope, RoutingSettings, RoutingSimulation, RoutingSimulationInput } from "../core/routing-intelligence-types.js";
import { assumedQuota, compareRankings } from "../core/routing-simulation.js";
import type { RoutingHost, RoutingSelector } from "./routing-selector.js";

/** Only readings the host already has. Nothing here may start a provider, refresh a quota or write to the database. */
export interface SimulationSource {
  selector: RoutingSelector;
  registry: ProviderRegistry;
  facts: Pick<RoutingHost, "quota" | "budgets" | "load">;
  /** Why a local budget refuses the call, or null. Null as provider: a budget no choice of provider avoids. */
  refusal(provider: ProviderName | null): string | null;
  route(health: (provider: ProviderName) => AgentHealth, quota: ProviderQuotaReader): RouteDecision;
}

/** The choice of Automatico with and without the hypothesis, by the same router, selector and ranking of a real task. */
export async function simulateRouting(scope: RoutingScope, { settings, providers }: RoutingSimulationInput, source: SimulationSource, now = new Date()): Promise<RoutingSimulation> {
  const baseline = await side(scope, null, [], source, now);
  const simulated = await side(scope, settings, providers, source, now);
  return { kind: scope.kind, baseline, simulated, comparison: compareRankings(baseline, simulated) };
}

function side(scope: RoutingScope, settings: RoutingSettings | null, providers: readonly RoutingAssumption[], { selector, registry, facts, refusal, route }: SimulationSource, now: Date): Promise<RoutingPreview> {
  const assumed = new Map(providers.map((item) => [item.provider, item]));
  const quota: ProviderQuotaReader = (provider) => assumedQuota(facts.quota(provider), assumed.get(provider)?.quota ?? null, now);
  const blocked = ({ provider, eligible, health }: RouteCandidate): string | null => {
    if (eligible) return null;
    const label = registry.label(provider);
    if (!health.available) return `${label}: indisponível nesta simulação.`;
    const signal = quota(provider);
    if (quotaSpent(signal)) {
      return `${label}: ${refusal(provider) ?? `cota esgotada${signal?.resetAt ? `, com renovação prevista para ${new Date(signal.resetAt).toLocaleString("pt-BR")}. O saldo só volta a valer depois de uma nova leitura` : ""}.`}`;
    }
    return signal?.unconfirmed ? `${label}: a cota estava esgotada e a renovação ainda não foi confirmada por uma nova leitura.` : `${label}: não atende a esta finalidade.`;
  };
  const decision = route((provider) => ({ provider, available: assumed.get(provider)?.unavailable !== true, authenticated: true, detail: "Situação presumida pelo simulador." }), quota);
  return selector.preview(scope, decision, {
    quota, blocked, budgets: facts.budgets,
    load: (provider) => {
      const load = facts.load(provider);
      return { ...load, reserved: assumed.get(provider)?.reserved ?? load.reserved };
    },
    suspension: ({ selected, candidates }) => {
      const shared = refusal(null);
      if (shared) return `Automático suspenso. ${shared}`;
      return selected ? null : `Automático suspenso: nenhum provedor estaria apto. ${candidates.flatMap((candidate) => blocked(candidate) ?? []).join(" ")}`.trim();
    },
    // Asking the provider would open a session, so every model with history is taken as announced.
    models: async (provider, recorded) => [...recorded, ...(registry.preferences(provider).defaultModel ? [registry.preferences(provider).defaultModel!] : [])]
  }, { settings, now });
}
