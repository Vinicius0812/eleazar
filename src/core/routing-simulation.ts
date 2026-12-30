import type { ProviderQuotaSignal } from "./contracts.js";
import { statusError } from "./errors.js";
import { parseRoutingSettings } from "./routing-intelligence.js";
import {
  routingCriteria, type RoutingAssumption, type RoutingParticipant, type RoutingRecord, type RoutingSimulationInput, type RoutingSimulationPlace, type RoutingSimulationRow
} from "./routing-intelligence-types.js";

const maxPromptLength = 4_000;
const maxResetMinutes = 60 * 24 * 60;

function fields(value: unknown, names: readonly string[]): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value) || Object.keys(value).length !== names.length || names.some((name) => !Object.hasOwn(value, name))) {
    throw statusError("Simulação inválida.", 400);
  }
  return value as Record<string, unknown>;
}
const integerUpTo = (value: unknown, max: number, min = 0): value is number => typeof value === "number" && Number.isInteger(value) && value >= min && value <= max;

/** `known`: registered providers. Two assumptions about the same provider would depend on their order, so they are refused. */
export function parseRoutingSimulation(input: unknown, known: readonly string[]): RoutingSimulationInput {
  const { prompt, settings, providers } = fields(input, ["prompt", "settings", "providers"]);
  if (typeof prompt !== "string" || prompt.length > maxPromptLength) throw statusError(`A tarefa hipotética aceita até ${maxPromptLength} caracteres.`, 400);
  if (!Array.isArray(providers)) throw statusError("Simulação inválida.", 400);
  const seen = new Set<string>();
  return { prompt: prompt.trim(), settings: settings === null ? null : parseRoutingSettings(settings), providers: providers.map((item): RoutingAssumption => {
    const { provider, unavailable, quota, reserved } = fields(item, ["provider", "unavailable", "quota", "reserved"]);
    if (typeof provider !== "string" || !known.includes(provider)) throw statusError("Provedor desconhecido na simulação.", 400);
    if (seen.has(provider)) throw statusError("Informe cada provedor uma única vez na simulação.", 400);
    seen.add(provider);
    if (typeof unavailable !== "boolean") throw statusError("Simulação inválida.", 400);
    if (reserved !== null && !integerUpTo(reserved, 100)) throw statusError("As execuções em andamento devem ser um número inteiro entre 0 e 100.", 400);
    if (quota === null) return { provider, unavailable, quota, reserved };
    const { usedPercent, resetMinutes } = fields(quota, ["usedPercent", "resetMinutes"]);
    if (!integerUpTo(usedPercent, 100)) throw statusError("A cota usada deve ser um número inteiro entre 0 e 100.", 400);
    if (resetMinutes !== null && !integerUpTo(resetMinutes, maxResetMinutes, 1)) throw statusError("A renovação deve ocorrer em até 60 dias.", 400);
    return { provider, unavailable, quota: { usedPercent, resetMinutes }, reserved };
  }) };
}

/** The local budget stays when it is tighter or blocked: the simulator only supposes another reading of the account. */
export function assumedQuota(current: ProviderQuotaSignal | null, quota: RoutingAssumption["quota"], now: Date): ProviderQuotaSignal | null {
  if (!quota || current?.blocked || (current?.source === "budget" && current.usedPercent > quota.usedPercent)) return current;
  return { usedPercent: quota.usedPercent, source: "account", resetAt: quota.resetMinutes === null ? null : new Date(now.getTime() + quota.resetMinutes * 60_000).toISOString() };
}

/** Pure: what changed between two rankings, in the order of the second. */
export function compareRankings(before: Pick<RoutingRecord, "participants">, after: Pick<RoutingRecord, "participants">): RoutingSimulationRow[] {
  const key = ({ provider, model }: RoutingParticipant) => JSON.stringify([provider, model]);
  const placed = ({ participants }: Pick<RoutingRecord, "participants">) => {
    let position = 0;
    return new Map(participants.map((item): [string, { item: RoutingParticipant; place: RoutingSimulationPlace }] =>
      [key(item), { item, place: { position: item.score === null ? null : position += 1, score: item.score, status: item.status, note: item.note } }]));
  };
  const [first, second] = [placed(before), placed(after)];
  return [...new Set([...second.keys(), ...first.keys()])].map((id) => {
    const [old, next] = [first.get(id), second.get(id)];
    const { provider, model } = (next ?? old)!.item;
    const changes = !old || !next || old.item.score === null || next.item.score === null ? [] : routingCriteria.map((criterion) => ({ criterion,
      points: Math.round(((next.item.indicators[criterion].contribution ?? 0) - (old.item.indicators[criterion].contribution ?? 0)) * 100) / 100 }))
      .filter(({ points }) => points !== 0).sort((left, right) => Math.abs(right.points) - Math.abs(left.points));
    return { provider, model, before: old?.place ?? null, after: next?.place ?? null, changes };
  });
}
