import { budgetApplies, budgetName, budgetRefusal, type BudgetCall, type ConsumptionView } from "./consumption-budget.js";
import type { ConsumptionOrigin } from "./consumption.js";

export interface BudgetTurn extends BudgetCall {
  origin: ConsumptionOrigin;
  model: string | null;
  minQuotaPercent?: number;
}
export interface BudgetAdmission {
  refusal: string | null;
  serial: boolean;
  release?: () => void;
}
interface Estimate extends BudgetTurn { tokens: number | null }
function knownTotal(turns: readonly Estimate[]): number | null {
  const known = turns.flatMap(({ tokens }) => tokens ?? []);
  return known.length ? known.reduce((sum, value) => sum + value, 0) : null;
}

/** One synchronous admission point in the owning host. A preview never acquires a lease. */
export class BudgetReservations {
  readonly #pending = new Set<Estimate>();

  describe(view: ConsumptionView): ConsumptionView {
    if (view.stage === "budget") for (const rule of view.budgets) {
      const own = [...this.#pending].filter((turn) => budgetApplies(rule, turn));
      if (own.length) rule.pending = {
        calls: own.length, estimatedTokens: knownTotal(own),
        withoutEstimate: own.filter((turn) => turn.tokens === null).length
      };
    }
    return view;
  }

  admit(view: ConsumptionView, turns: readonly BudgetTurn[], estimate: (turn: BudgetTurn) => number | null, reserve: boolean): BudgetAdmission {
    const allowed = { refusal: null, serial: false };
    if (view.stage !== "budget" || !view.budgets.length) return allowed;
    const estimates: Estimate[] = [];
    for (const turn of turns) {
      const refusal = budgetRefusal(view.budgets, turn, view.budget.blockPercent);
      if (refusal) return { refusal, serial: false };
      if (view.budgets.some((rule) => budgetApplies(rule, turn))) estimates.push({ ...turn, tokens: estimate(turn) });
    }
    for (const rule of view.budgets) {
      const own = estimates.filter((turn) => budgetApplies(rule, turn));
      if (!own.length) continue;
      const unknown = own.some(({ tokens }) => tokens === null);
      // Without a range, share the same budget only in sequence, checking actual usage between turns.
      const parallel = own.filter(({ origin }) => origin !== "coordination_consolidation");
      if (parallel.length > 1 && parallel.some(({ tokens }) => tokens === null)) allowed.serial = true;
      const pending = rule.pending;
      const label = budgetName(rule) + (rule.scope === "provider" ? ` (${rule.target})` : "");
      if (pending && (unknown || pending.withoutEstimate)) {
        return { refusal: `O ${label} já tem uma reserva em andamento e falta estimativa para o envio simultâneo. Nada foi enviado.`, serial: false };
      }
      const minimum = Math.max(...own.map((turn) => turn.minQuotaPercent ?? 0),
        ...[...this.#pending].filter((turn) => budgetApplies(rule, turn)).map((turn) => turn.minQuotaPercent ?? 0));
      const ceiling = Math.min(view.budget.blockPercent, 100 - minimum);
      const reserved = pending?.estimatedTokens ?? 0;
      const requested = knownTotal(own);
      const committed = rule.used + reserved;
      const projected = (committed + (requested ?? 0)) * 100;
      const threshold = rule.limit * ceiling;
      // An incomplete forecast cannot fit when the known part already leaves no margin.
      if (projected > threshold || (unknown && projected === threshold) || committed * 100 >= rule.limit * view.budget.blockPercent) {
        const margin = minimum ? ` Reserva mínima da automação: ${minimum}%.` : "";
        const forecast = requested === null ? "sem estimativa" : `${requested} estimados${unknown ? " (estimativa incompleta)" : ""}`;
        return { refusal: `Sem margem no ${label}: ${rule.used} tokens registrados, ${reserved} reservados e ${forecast}. Limite de envio: ${ceiling}% de ${rule.limit}.${margin} Nada foi enviado.`, serial: false };
      }
    }
    const entry = estimates[0];
    if (!reserve || !entry) return allowed;
    this.#pending.add(entry);
    return { ...allowed, release: () => { this.#pending.delete(entry); } };
  }
}
