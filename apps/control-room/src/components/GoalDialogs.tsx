import { useState, type FormEvent } from "react";

import { goalNightSettings } from "../../../../src/core/goal-night.js";
import type { GoalPlanRecord, GoalPlanView } from "../../../../src/core/goal-plan-types.js";
import type { GoalRunView } from "../../../../src/core/goal-run-types.js";
import type { ControlRoomClient, MemoryRef, ProviderStatus } from "../services/contracts.js";
import type { GoalStepMemory } from "../services/goal-client.js";
import { count, dateTime, goalFailure, nextActionText } from "./goal-labels.js";
import { Modal } from "./Modal.js";
import { MemoryPicker } from "./ProjectMemory.js";
import { Select } from "./Select.js";

export interface ReasonRequest { title: string; intro: string; confirm: string; required: boolean; danger?: boolean; run(reason: string | undefined): Promise<unknown> }

function useSubmit(work: () => Promise<unknown>) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  async function submit(event: FormEvent) {
    event.preventDefault();
    setBusy(true);
    setError("");
    try { await work(); }
    catch (reason) { setError(goalFailure(reason)); setBusy(false); }
  }
  return { busy, error, submit: (event: FormEvent) => void submit(event) };
}

export function GoalReasonDialog({ request, onClose }: { request: ReasonRequest; onClose(): void }) {
  const [reason, setReason] = useState("");
  const { busy, error, submit } = useSubmit(() => request.run(reason.trim() || undefined));
  return <Modal title={request.title} onClose={onClose} busy={busy}>
    <form className="automation-form" onSubmit={submit}>
      <p>{request.intro}</p>
      <label>{request.required ? "Motivo" : "Motivo (opcional)"}<textarea rows={3} maxLength={500} required={request.required} value={reason} onChange={(event) => setReason(event.target.value)} /></label>
      {error && <p role="alert">{error}</p>}
      <div className="form-actions">
        <button type="button" className="secondary" disabled={busy} onClick={onClose}>Voltar</button>
        <button className={request.danger ? "secondary danger" : "primary"} disabled={busy || request.required && !reason.trim()}>{busy ? "Aguarde…" : request.confirm}</button>
      </div>
    </form>
  </Modal>;
}

export interface LaunchChoice { attended: boolean; acceptChanges: string[]; retryAttemptId: string | null; memories: GoalStepMemory[] }

/** Start, resume and retry. Each thing that may cost, repeat or leave the machine has its own confirmation, never marked beforehand. */
export function GoalLaunchDialog({ client, run, record, stepTitle, onLaunch, onClose }: {
  client: ControlRoomClient; run: GoalRunView; record: GoalPlanRecord | null; stepTitle(id: string): string; onLaunch(choice: LaunchChoice): Promise<unknown>; onClose(): void;
}) {
  // What was confirmed is what was on screen when it opened.
  const [seen] = useState(run);
  const [plan] = useState(record);
  const { goal, next, changes } = seen;
  const { limits, projectId } = goal.definition;
  // What was completed, or only waits for the verification, is not sent again.
  const steps = client.listUsableMemories ? (plan?.plan.steps ?? []).filter(({ id, status }) => status !== "completed" && !(next?.action === "verify" && next.stepId === id)) : [];
  const [chosen, setChosen] = useState<Record<string, MemoryRef[]>>({});
  const [opened, setOpened] = useState<string[]>([]);
  const memories = steps.flatMap(({ id: stepId }) => (chosen[stepId] ?? []).map(({ id, version }) => ({ stepId, id, version })));
  const retry = next?.action === "retry" ? next.attemptId : null;
  const attended = goalNightSettings(goal.definition) !== null;
  const confirmations = [
    { id: "cost", text: "Entendo que as etapas são enviadas a um provedor e podem consumir a minha cota." },
    ...(retry ? [{ id: "retry", text: "Conferi a tentativa anterior e quero enviar esta etapa de novo." }] : []),
    ...(attended ? [{ id: "attended", text: "Vou acompanhar esta execução da Madrugada até o fim." }] : []),
    // Tied to the exact choice: changing it asks again.
    ...(memories.length ? [{ id: `memories:${JSON.stringify(memories)}`, text: `Confirmo o envio de ${memories.length} memória(s) selecionada(s) aos provedores das etapas escolhidas.` }] : []),
    ...changes.map(({ directoryId, digest }) => ({ id: `change:${directoryId}:${digest}`,
      text: `Conferi os arquivos e aceito a mudança externa em ${seen.worktrees.find((item) => item.directoryId === directoryId)?.branch ?? "uma worktree"} (${digest.slice(0, 12)}).` }))
  ];
  const [marked, setMarked] = useState<string[]>([]);
  const { busy, error, submit } = useSubmit(() => onLaunch({ attended, retryAttemptId: retry, acceptChanges: [...new Set(changes.map(({ digest }) => digest))], memories }));
  const label = goal.status === "ready" ? "Iniciar execução" : retry ? "Repetir etapa" : "Retomar execução";
  return <Modal title={label} onClose={onClose} busy={busy}>
    <form className="automation-form" onSubmit={submit}>
      {next && <p><strong>Agora:</strong> {nextActionText(next, stepTitle)}</p>}
      <p>Depois, a execução segue etapa por etapa até terminar, pausar ou precisar de você.</p>
      <p className="orchestration-meta">Limites: {count(Math.max(0, limits.maxTokens - goal.usage.tokens))} de {count(limits.maxTokens)} tokens e {count(Math.max(0, limits.maxAttempts - goal.usage.attempts))} tentativas livres, até {dateTime(limits.deadline)}.</p>
      {steps.length > 0 && <div className="goal-memories" role="group" aria-label="Memórias por etapa">
        <p className="orchestration-meta">Memórias aprovadas são opcionais, e nenhuma entra sozinha. A escolha vale só para esta execução: ao retomar, escolha de novo.</p>
        {steps.map(({ id, areaIds }) => <div key={id}>
          <button type="button" className="secondary" disabled={busy} aria-expanded={opened.includes(id)}
            onClick={() => setOpened((items) => items.includes(id) ? items.filter((item) => item !== id) : [...items, id])}>Memórias para {stepTitle(id)} ({chosen[id]?.length ?? 0})</button>
          {/* The scope is the one the host checks: the Area of the step, or the whole project. */}
          {opened.includes(id) && <MemoryPicker client={client} projectId={projectId} areaId={areaIds[0] ?? null} selected={chosen[id] ?? []} disabled={busy}
            label={`Memórias aprovadas para ${stepTitle(id)}`} target="nesta etapa" onChange={(items) => setChosen((current) => ({ ...current, [id]: items }))} />}
        </div>)}
      </div>}
      {confirmations.map(({ id, text }) => <label key={id} className="automation-check"><input type="checkbox" checked={marked.includes(id)} disabled={busy}
        onChange={(event) => setMarked((items) => event.target.checked ? [...items, id] : items.filter((item) => item !== id))} /> {text}</label>)}
      {error && <p role="alert">{error}</p>}
      <div className="form-actions">
        <button type="button" className="secondary" disabled={busy} onClick={onClose}>Voltar</button>
        <button className="primary" disabled={busy || confirmations.some(({ id }) => !marked.includes(id))}>{busy ? "Aguarde…" : label}</button>
      </div>
    </form>
  </Modal>;
}

export interface GenerateChoice { ceiling: { maxTokens: number; maxDurationMinutes: number }; planner: { provider: string; model: string | null } | null; agent: { provider: string; model: string | null } | null; replaceManualPlan: boolean }

export function GoalGenerateDialog({ plan, providers, onGenerate, onClose }: { plan: GoalPlanView; providers: ProviderStatus[]; onGenerate(choice: GenerateChoice): void; onClose(): void }) {
  const { goal, record } = plan;
  const left = Math.max(1, goal.definition.limits.maxTokens - goal.usage.tokens);
  const manual = record?.plan.origin === "operator";
  const [tokens, setTokens] = useState(String(Math.min(30_000, left)));
  const [minutes, setMinutes] = useState("5");
  const [planner, setPlanner] = useState({ provider: "", model: "" });
  const [agent, setAgent] = useState({ provider: "", model: "" });
  const [cost, setCost] = useState(false);
  const [replace, setReplace] = useState(false);
  const agents = [{ value: "", label: "Automático" }, ...goal.definition.allowedProviders.map((id) => ({ value: id, label: providers.find(({ provider }) => provider === id)?.label ?? id }))];
  const choice = ({ provider, model }: typeof planner) => provider ? { provider, model: model.trim() || null } : null;
  function submit(event: FormEvent) {
    event.preventDefault();
    onGenerate({ ceiling: { maxTokens: Number(tokens), maxDurationMinutes: Number(minutes) }, planner: choice(planner), agent: choice(agent), replaceManualPlan: manual });
  }
  return <Modal title="Gerar plano com IA" onClose={onClose}>
    <form className="automation-form" onSubmit={submit}>
      <p>Um único pedido, sem ferramentas. Vão ao provedor a meta, as políticas e o plano atual. O resultado espera a sua revisão.</p>
      <div className="automation-grid">
        <label>Teto de tokens<input type="number" required min={1} max={left} value={tokens} onChange={(event) => setTokens(event.target.value)} /></label>
        <label>Teto de minutos (1 a 60)<input type="number" required min={1} max={60} value={minutes} onChange={(event) => setMinutes(event.target.value)} /></label>
        <label>Quem planeja<Select aria-label="Quem planeja" value={planner.provider} options={agents} onChange={(provider) => setPlanner({ provider, model: "" })} /></label>
        {planner.provider && <label>Modelo do planejador (opcional)<input maxLength={200} value={planner.model} onChange={(event) => setPlanner({ ...planner, model: event.target.value })} /></label>}
        <label>Quem executa as etapas<Select aria-label="Quem executa as etapas" value={agent.provider} options={agents} onChange={(provider) => setAgent({ provider, model: "" })} /></label>
        {agent.provider && <label>Modelo das etapas (opcional)<input maxLength={200} value={agent.model} onChange={(event) => setAgent({ ...agent, model: event.target.value })} /></label>}
      </div>
      <p className="orchestration-meta">O tempo interrompe o pedido; os tokens, não. Um excesso é cobrado da meta.</p>
      <label className="automation-check"><input type="checkbox" checked={cost} onChange={(event) => setCost(event.target.checked)} /> Entendo que isto consome a minha cota, mesmo se o plano for recusado.</label>
      {manual && <label className="automation-check"><input type="checkbox" checked={replace} onChange={(event) => setReplace(event.target.checked)} /> Quero gerar uma nova versão sobre o plano que escrevi.</label>}
      <div className="form-actions">
        <button type="button" className="secondary" onClick={onClose}>Voltar</button>
        <button className="primary" disabled={!cost || manual && !replace}>Enviar pedido</button>
      </div>
    </form>
  </Modal>;
}
