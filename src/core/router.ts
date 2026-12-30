import { supportsAreaExecution, type AgentAdapter, type AgentHealth, type ProviderQuotaReader, type ProviderQuotaRefresh, type ProviderQuotaSignal, type RouteCandidate, type RouteDecision, type RouteRequest, type TaskKind } from "./contracts.js";
import type { ProviderRegistration, ProviderRegistry } from "./provider-registry.js";

const taskPatterns: ReadonlyArray<readonly [TaskKind, RegExp]> = [
  ["review", /\b(review|revis(?:ar|e|ao)|auditar|avaliar|code review)\b/i],
  ["testing", /\b(test(?:e|es|ar|ando|ing)?|vitest|jest|pytest|spec|coverage|cobertura)\b/i],
  [
    "research",
    /\b(pesquis(?:a|ar|e|ando)|research|compar(?:ar|e|acao)|investig(?:ar|ue|acao))\b/i
  ],
  ["planning", /\b(plan(?:o|ejar|eje|ning)?|arquitetura|architecture|design|roadmap)\b/i],
  ["documentation", /\b(document(?:ar|e|acao|ation)?|readme|docs?|manual)\b/i],
  [
    "implementation",
    /\b(implement(?:ar|e|acao)?|cri(?:ar|e)|build|fix|corrigir|refactor|refator(?:ar|acao)|codigo|code)\b/i
  ]
];

/** Weight of a provider whose descriptor declares no affinity at all. */
const neutralScore = 50;
/** From this share of the allowance on, Automatico prefers the other providers. */
export const quotaWarningPercent = 80;
export const quotaWarningPenalty = 40;
export const blockedBudgetReason = "orcamento local bloqueado";

export function classifyTask(prompt: string): TaskKind {
  const normalizedPrompt = prompt.normalize("NFD").replace(/\p{Diacritic}/gu, "");

  for (const [kind, pattern] of taskPatterns) {
    if (pattern.test(normalizedPrompt)) {
      return kind;
    }
  }

  return "unknown";
}

/**
 * Automatico compares every enabled provider that takes part in it and only selects one whose login is confirmed.
 * An explicit choice is never replaced by another provider: the task would go to a company the operator did not pick.
 */
export class Router {
  #quota: ProviderQuotaReader = () => null;
  #refreshQuota: ProviderQuotaRefresh = async () => undefined;

  constructor(private readonly registry: ProviderRegistry) {}

  /** Uses the host allowance for routing and dispatch admission. `refresh` runs before each choice. */
  useQuota(reader: ProviderQuotaReader, refresh: ProviderQuotaRefresh = async () => undefined): void {
    this.#quota = reader;
    this.#refreshQuota = refresh;
  }

  async route(request: RouteRequest): Promise<RouteDecision> {
    const taskKind = request.taskKind ?? classifyTask(request.prompt);
    const explicit = request.preferredProvider !== undefined;
    const pool = this.#pool(request);
    // A reading that fails leaves the quota as it was known.
    await this.#refreshQuota(pool.map(({ descriptor }) => descriptor.id)).catch(() => undefined);
    return decision(taskKind, await Promise.all(pool.map(async (registration) => this.#candidate(registration, await this.#health(registration), taskKind, explicit, this.#quota))));
  }

  /** The rules of `route` under a hypothesis. It is synchronous: no provider is started, asked or read again. */
  simulate(request: RouteRequest, health: (provider: string) => AgentHealth, quota: ProviderQuotaReader): RouteDecision {
    const taskKind = request.taskKind ?? classifyTask(request.prompt);
    return decision(taskKind, this.#pool(request).map((registration) =>
      this.#candidate(registration, health(registration.descriptor.id), taskKind, request.preferredProvider !== undefined, quota)));
  }

  quota(provider: string): ProviderQuotaSignal | null { return this.#quota(provider); }

  quotaExhausted(provider: string): boolean { return quotaSpent(this.quota(provider)); }

  #pool(request: RouteRequest): ProviderRegistration[] {
    return this.registry.list().filter(({ descriptor }) => {
      if (request.requireToolDenial && !descriptor.supportsToolDenial) return false;
      if (request.requireRestricted && (!descriptor.restrictedExecution || descriptor.transport !== "acp")) return false;
      if (request.requireAreaExecution && !supportsAreaExecution(descriptor)) return false;
      if (request.requireAutonomy && (!descriptor.supportsAutonomy || descriptor.transport !== "acp")) return false;
      if (request.preferredProvider !== undefined) return descriptor.id === request.preferredProvider;
      const preferences = this.registry.preferences(descriptor.id);
      return preferences.enabled && preferences.automatic && descriptor.roles.implementer;
    });
  }

  #candidate(registration: ProviderRegistration, health: AgentHealth, taskKind: TaskKind, explicit: boolean, reader: ProviderQuotaReader): RouteCandidate {
    const { adapter, descriptor } = registration;
    const quota = reader(descriptor.id);
    return { ...this.#score(registration, health, taskKind, explicit, quota), eligible: health.available && adapter.supportedTasks.has(taskKind) &&
      loginAccepted(health, adapter, explicit) && !quotaSpent(quota) && (explicit || !quota?.unconfirmed) };
  }

  async #health({ descriptor, adapter }: ProviderRegistration): Promise<AgentHealth> {
    if (!this.registry.preferences(descriptor.id).enabled) {
      return { provider: descriptor.id, available: false, authenticated: null, detail: "Desativado na tela Provedores." };
    }
    const health = await adapter.health();
    if (!health.available || health.authenticated !== null || !adapter.verify) return health;
    // The CLI cannot tell whether it is signed in: opening a session, without a prompt, can.
    const verification = await adapter.verify();
    return { ...health, authenticated: verification.authenticated, detail: verification.detail };
  }

  #score({ descriptor, adapter }: ProviderRegistration, health: AgentHealth, taskKind: TaskKind, explicit: boolean, quota: ProviderQuotaSignal | null): RouteCandidate {
    const reasons: string[] = [];
    let score = descriptor.affinity[taskKind] ?? descriptor.affinity.unknown ?? neutralScore;
    reasons.push(`afinidade ${taskKind}: ${score}`);

    if (!adapter.supportedTasks.has(taskKind)) {
      score -= 30;
      reasons.push("tarefa fora das capacidades declaradas: -30");
    }

    if (explicit) {
      score += 100;
      reasons.push("preferencia explicita: +100");
    }

    if (quota?.blocked) {
      score -= 200;
      reasons.push(blockedBudgetReason);
    } else if (quota?.unconfirmed) {
      if (!explicit) score -= 200;
      reasons.push("renovacao da cota nao confirmada");
    } else if (quota && quota.usedPercent >= 100) {
      score -= 200;
      reasons.push(`cota esgotada (${Math.round(quota.usedPercent)}% ${quota.source === "account" ? "do limite da conta" : "do orcamento diario"})`);
    } else if (quota && quota.usedPercent >= quotaWarningPercent) {
      score -= quotaWarningPenalty;
      reasons.push(`cota em ${Math.round(quota.usedPercent)}%: -${quotaWarningPenalty}`);
    }

    if (!health.available) {
      score = -1_000;
      reasons.push("provedor indisponivel");
    } else if (health.authenticated === false) {
      score = -900;
      reasons.push("provedor sem autenticacao");
    } else if (health.authenticated === null && !explicit) {
      score = -800;
      reasons.push("autenticacao nao confirmada");
    }

    return { provider: descriptor.id, score, reasons, health };
  }
}

/** Nothing can be sent with this reading, not even by an explicit choice. */
export function quotaSpent(quota: ProviderQuotaSignal | null): boolean {
  return quota !== null && (quota.blocked === true || (quota.usedPercent >= 100 && !quota.unconfirmed));
}

function decision(taskKind: TaskKind, candidates: RouteCandidate[]): RouteDecision {
  candidates.sort((left, right) => right.score - left.score);
  return { taskKind, selected: candidates.find((candidate) => candidate.eligible)?.provider ?? null, candidates };
}

/** An explicit choice may try a provider whose login only shows up when a session is opened. */
function loginAccepted(health: AgentHealth, adapter: AgentAdapter, explicit: boolean): boolean {
  return health.authenticated === true || (explicit && health.authenticated === null && adapter.verify !== undefined);
}
