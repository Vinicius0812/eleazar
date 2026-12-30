import { providerLabel } from "./CoordinationReview.js";
import type { RoutingCandidate, RoutingFallback, RoutingRecord } from "../services/contracts.js";

const stageLabel: Record<RoutingFallback["stage"], string> = { selection: "Antes de reservar a tarefa", queue: "Na fila", start: "Antes de enviar o pedido" };
const targetName = ({ provider, model }: { provider: string; model: string | null }) => `${providerLabel(provider)} · ${model ?? "modelo padrão"}`;
const percent = (value: number) => `${value.toLocaleString("pt-BR", { maximumFractionDigits: 1 })}%`;

/** Who ended up with the task: the last provider that took over, or the one it was reserved for. */
export function finalChoice({ selected, fallbacks = [] }: RoutingRecord): RoutingRecord["selected"] {
  return fallbacks.reduce<RoutingRecord["selected"]>((current, { to }) => to ?? current, selected);
}

/** The event of an execution carries the same step the decision keeps. Null when it is not one. */
export function fallbackOf(payload: Record<string, unknown>): RoutingFallback | null {
  const { stage, from, to, reason, choice, skipped } = payload;
  const target = (value: unknown) => typeof value === "object" && value !== null && "provider" in value && typeof value.provider === "string";
  return typeof stage === "string" && Object.hasOwn(stageLabel, stage) && target(from) && (to === null || target(to)) &&
    typeof reason === "string" && typeof choice === "string" && Array.isArray(skipped) ? payload as unknown as RoutingFallback : null;
}

export function FallbackTrail({ fallbacks }: { fallbacks: readonly RoutingFallback[] }) {
  if (!fallbacks.length) return null;
  return <section aria-label="Trocas automáticas">
    <h4>Trocas automáticas</h4>
    <p className="orchestration-meta">O pedido não tinha sido enviado em nenhuma destas trocas.</p>
    <ol className="orchestration-steps">{fallbacks.map((step, index) => <li key={`${step.at}:${index}`}>
      <strong>{targetName(step.from)} → {step.to ? targetName(step.to) : "nenhuma alternativa"}</strong>
      <p className="orchestration-meta">{stageLabel[step.stage]} · <time dateTime={step.at}>{new Date(step.at).toLocaleString("pt-BR")}</time></p>
      <p>Motivo: {step.reason}</p>
      <p>{step.choice}</p>
      {step.skipped.length > 0 && <ul>{step.skipped.map(({ provider, reason }) => <li key={provider}>{providerLabel(provider)} descartado: {reason}</li>)}</ul>}
    </li>)}</ol>
  </section>;
}

/** Everyone the router looked at, so that a provider without history also has its reason on screen. */
export function CandidateList({ candidates, chosen }: { candidates: readonly RoutingCandidate[]; chosen: string | null }) {
  if (!candidates.length) return null;
  return <section aria-label="Provedores considerados">
    <h4>Provedores considerados</h4>
    <ul>{candidates.map(({ provider, affinity, blocked, usedPercent, reserved, limit }) => <li key={provider}>
      <strong>{providerLabel(provider)}</strong> ({provider === chosen ? "escolhido" : blocked ? "descartado" : "alternativa"}):{" "}
      {blocked ? `${blocked} ` : ""}Afinidade {affinity.toLocaleString("pt-BR")}, {usedPercent === null ? "cota desconhecida" : `cota em ${percent(usedPercent)}`}, {reserved} de {limit} vagas ocupadas.
    </li>)}</ul>
  </section>;
}
