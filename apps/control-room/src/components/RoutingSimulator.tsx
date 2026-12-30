import { useRef, useState, type ReactNode } from "react";

import { providerLabel } from "./CoordinationReview.js";
import { criterionLabel, draftOf, number, participantName, settingsOf, statusLabel, strategies, type SettingsDraft } from "./routing-labels.js";
import { Select } from "./Select.js";
import { hostReadError } from "./UsageHistory.js";
import { defaultRoutingSettings, routingCriteria, routingStrategies } from "../../../../src/core/routing-intelligence-types.js";
import { taskPurposes } from "../services/purpose-defaults.js";
import type { ControlRoomClient, RoutingRecord, RoutingSimulation, RoutingSimulationInput, RoutingSimulationPlace, TaskPurpose } from "../services/contracts.js";

/** An empty field keeps what the host knows. */
interface Assumed { unavailable: boolean; used: string; resetHours: string; reserved: string }
const untouched: Assumed = { unavailable: false, used: "", resetHours: "", reserved: "" };
interface Hypothesis { prompt: string; /** Null keeps the settings in force. */ draft: SettingsDraft | null; providers: Record<string, Assumed> }
const nothing: Hypothesis = { prompt: "", draft: null, providers: {} };

function inputOf({ prompt, draft, providers }: Hypothesis): RoutingSimulationInput {
  return { prompt, settings: draft && settingsOf(draft), providers: Object.entries(providers)
    .filter(([, { unavailable, used, reserved }]) => unavailable || used !== "" || reserved !== "")
    .map(([provider, { unavailable, used, resetHours, reserved }]) => ({ provider, unavailable, reserved: reserved === "" ? null : Number(reserved),
      quota: used === "" ? null : { usedPercent: Number(used), resetMinutes: resetHours === "" ? null : Number(resetHours) * 60 } })) };
}
const choiceName = ({ selected }: RoutingRecord) => selected ? participantName(selected) : "nenhum provedor apto";
const signed = (value: number) => `${value > 0 ? "+" : ""}${number(value)}`;

/** A hypothetical task beside the current situation. It never saves a setting, creates a task or asks a provider. */
export function RoutingSimulator({ client, projectId, areaId, kind, renderRecord }: {
  client: ControlRoomClient; projectId: string; areaId: string; kind: TaskPurpose; renderRecord(record: RoutingRecord): ReactNode;
}) {
  const [hypothesis, setHypothesis] = useState(nothing);
  const [result, setResult] = useState<RoutingSimulation | null>(null);
  const [stale, setStale] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  /** A change typed while the host answers is still not simulated. */
  const edits = useRef(0);

  const change = (patch: Partial<Hypothesis>) => { edits.current += 1; setHypothesis((value) => ({ ...value, ...patch })); setStale(true); };
  async function run(next: Hypothesis) {
    const started = edits.current;
    setBusy(true);
    setError("");
    try {
      setResult(await client.simulateRouting!({ projectId, kind, ...(areaId ? { areaId } : {}) }, inputOf(next)));
      setStale(edits.current !== started);
    } catch (reason) { setError(hostReadError(reason, "Não foi possível simular a escolha.")); }
    finally { setBusy(false); }
  }

  const intro = <p>Descreva uma tarefa hipotética e mude pesos, disponibilidade e cotas para ver quem o Automático escolheria. Nada é salvo, nenhuma tarefa é criada e nenhum provedor é consultado.</p>;
  const alert = error && <p role="alert">{error}</p>;
  if (!result) return <>{intro}{alert}
    <div className="orchestration-actions"><button type="button" className="secondary" disabled={busy} onClick={() => void run(nothing)}>{busy ? "Abrindo…" : "Abrir simulador"}</button></div></>;

  const draft = hypothesis.draft ?? draftOf(result.baseline.settings);
  const update = (patch: Partial<SettingsDraft>) => change({ draft: { ...draft, ...patch } });
  const assume = (provider: string, patch: Partial<Assumed>) => change({ providers: { ...hypothesis.providers, [provider]: { ...(hypothesis.providers[provider] ?? untouched), ...patch } } });
  const field = (label: string, value: string, min: number, max: number, onChange: (value: string) => void, optional = false, name = label) => <label key={label}>{label}
    <input type="number" inputMode="numeric" aria-label={name} required={!optional} min={min} max={max} step={1} value={value} placeholder={optional ? "Atual" : undefined}
      onChange={(event) => onChange(event.target.value)} /></label>;

  return <>
    {intro}
    <form aria-label="Simulador de roteamento" onSubmit={(event) => { event.preventDefault(); if (!busy) void run(hypothesis); }}>
      <div className="orchestration-filters routing-fields">
        <label>Tarefa hipotética<input type="text" maxLength={4_000} value={hypothesis.prompt} placeholder="Opcional" onChange={(event) => change({ prompt: event.target.value })} /></label>
        <label>Estratégia<Select aria-label="Estratégia simulada" value={draft.strategy} onChange={(strategy) => update({ strategy, ...(strategy === "custom" ? {} : { weights: draftOf(defaultRoutingSettings).weights }) })}
          options={routingStrategies.map((value) => ({ value, ...strategies[value] }))} /></label>
        {draft.strategy === "custom" && routingCriteria.map((criterion) => field(`Peso: ${criterionLabel[criterion].toLowerCase()}`, draft.weights[criterion], 0, 100,
          (value) => update({ weights: { ...draft.weights, [criterion]: value } }), false, `Peso simulado: ${criterionLabel[criterion].toLowerCase()}`))}
        {field("Amostra mínima", draft.minSamples, 1, 50, (minSamples) => update({ minSamples }), false, "Amostra mínima simulada")}
        {field("Período em dias", draft.periodDays, 1, 365, (periodDays) => update({ periodDays }), false, "Período simulado em dias")}
      </div>
      <p className="orchestration-meta">A descrição só serve para reconhecer a finalidade; sem ela, vale a escolhida na página. Para mudar os pesos, escolha a estratégia Personalizada.</p>
      {(result.baseline.candidates ?? []).map(({ provider }) => {
        const label = providerLabel(provider);
        const { unavailable, used, resetHours, reserved } = hypothesis.providers[provider] ?? untouched;
        return <fieldset key={provider} className="routing-assumption">
          <legend>{label}</legend>
          <div className="orchestration-filters routing-fields">
            <label className="routing-check"><input type="checkbox" aria-label={`${label} indisponível`} checked={unavailable} onChange={(event) => assume(provider, { unavailable: event.target.checked })} />Indisponível</label>
            {field("Cota usada, em %", used, 0, 100, (value) => assume(provider, { used: value, ...(value === "" ? { resetHours: "" } : {}) }), true, `Cota usada de ${label}, em %`)}
            {used !== "" && field("Renova em horas", resetHours, 1, 1_440, (value) => assume(provider, { resetHours: value }), true, `Renovação de ${label}, em horas`)}
            {field("Execuções em andamento", reserved, 0, 100, (value) => assume(provider, { reserved: value }), true, `Execuções em andamento de ${label}`)}
          </div>
        </fieldset>;
      })}
      <p className="orchestration-meta">Campos vazios mantêm o que o host já sabe. A cota digitada substitui a da conta; os orçamentos locais continuam valendo.</p>
      {alert}
      <div className="orchestration-actions">
        <button className="primary" disabled={busy}>{busy ? "Simulando…" : "Simular"}</button>
        <button type="button" className="secondary" disabled={busy} onClick={() => { change(nothing); void run(nothing); }}>Limpar hipótese</button>
      </div>
    </form>
    {stale && !busy && <p role="status">O resultado abaixo ainda não considera as últimas mudanças.</p>}
    <Result result={result} renderRecord={renderRecord} />
  </>;
}

function Result({ result: { kind, baseline, simulated, comparison }, renderRecord }: { result: RoutingSimulation; renderRecord(record: RoutingRecord): ReactNode }) {
  const [before, after] = [choiceName(baseline), choiceName(simulated)];
  return <section aria-label="Resultado da simulação">
    <h3>Resultado da simulação</h3>
    <p><strong>{before === after ? `A escolha continua: ${after}.` : `A escolha mudaria de ${before} para ${after}.`}</strong> Finalidade: {(taskPurposes as Record<string, string>)[kind]?.toLowerCase() ?? "não reconhecida"}.</p>
    {simulated.estimate.suspended && <p className="orchestration-warning">{simulated.estimate.suspended}</p>}
    {comparison.length > 0 ? <div className="routing-table routing-comparison" role="region" aria-label="Comparativo da simulação" tabIndex={0}><table>
      <thead><tr><th scope="col">Participante</th><th scope="col">Situação atual</th><th scope="col">Simulação</th><th scope="col">Motivos</th></tr></thead>
      <tbody>{comparison.map((row) => <tr key={JSON.stringify([row.provider, row.model])}>
        <th scope="row">{participantName(row)}</th><Place place={row.before} /><Place place={row.after} />
        <td>{row.changes.slice(0, 3).map(({ criterion, points }) => `${criterionLabel[criterion]} ${signed(points)}`).join(", ") || (row.after?.note ? "" : "Sem mudança nos critérios")}
          {row.after?.note && <small>{row.after.note}</small>}
          {row.before?.note && row.before.note !== row.after?.note && <small>Antes: {row.before.note}</small>}</td>
      </tr>)}</tbody>
    </table></div> : <p>Nenhuma execução comparável no período. A escolha segue a afinidade.</p>}
    <h3>Por que esta escolha na simulação?</h3>
    {renderRecord(simulated)}
    <p className="orchestration-meta">Os dois lados usam o histórico real deste escopo e presumem login confirmado e modelos anunciados. Por isso, a situação atual pode diferir da comparação acima, que consulta os provedores.</p>
  </section>;
}

function Place({ place }: { place: RoutingSimulationPlace | null }) {
  if (!place) return <td>Fora do período</td>;
  return <td>{place.score === null ? "Sem nota" : `${place.position}º, ${number(place.score)}`}<small>{statusLabel[place.status]}</small></td>;
}
