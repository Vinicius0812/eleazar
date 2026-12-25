import { useCallback, useEffect, useRef, useState } from "react";

import { chatReferenceLabel } from "./ChatReferences.js";
import type { ChatReference } from "../services/chat-reference-types.js";
import type {
  ControlRoomClient, CoordinationParticipant, CoordinationPlan, CoordinationReport, CoordinationResult, CoordinationRun, CoordinationView, GroupCliProviderOption
} from "../services/contracts.js";
import "./coordination.css";

const refreshMs = 1_000;
const maxSubtasks = 6;
const inProgress = (item: CoordinationView) => item.status === "planning" || item.status === "running";
const names: Record<CoordinationParticipant["provider"], string> = { claude: "Claude", codex: "Codex", antigravity: "Antigravity" };
const participantLabel = ({ provider, model }: CoordinationParticipant) => `${names[provider]} · ${model}`;
const statusLabel: Record<CoordinationView["status"], string> = {
  planning: "Montando o plano", draft: "Aguardando sua aprovação", running: "Em execução", finished: "Encerrada"
};
const runLabel: Record<CoordinationRun["status"], string> = {
  running: "Em execução", consolidating: "Consolidando", done: "Concluída", partial: "Concluída com ressalvas", failed: "Sem respostas", cancelled: "Cancelada", interrupted: "Interrompida"
};
const resultLabel: Record<CoordinationResult["status"], string> = {
  pending: "Na fila", running: "Respondendo", done: "Concluída", failed: "Falhou", cancelled: "Cancelada", blocked: "Não iniciada", interrupted: "Interrompida"
};
const criterionLabel: Record<CoordinationReport["criteria"][number]["status"], string> = { met: "Atendido", unmet: "Não atendido", unverified: "Não verificado" };

export const eligibleProviders = (providers: readonly GroupCliProviderOption[] = []) => providers.filter((item) => item.available === true && Boolean(item.models?.length));

/** One control for provider and model: only pairs announced by the isolated text transport. */
export function ParticipantSelect({ label, value, providers, disabled, onChange }: {
  label: string;
  value: CoordinationParticipant | null;
  providers: readonly GroupCliProviderOption[];
  disabled?: boolean;
  onChange(next: CoordinationParticipant | null): void;
}) {
  const options = eligibleProviders(providers).flatMap((provider) => (provider.models ?? []).map((model) => ({
    participant: { provider: provider.id, model: model.id }, label: `${provider.label} · ${model.name}`
  })));
  const selected = options.findIndex(({ participant }) => participant.provider === value?.provider && participant.model === value.model);
  return <select aria-label={label} value={selected < 0 ? "" : String(selected)} disabled={disabled}
    onChange={(event) => onChange(event.target.value === "" ? null : options[Number(event.target.value)]?.participant ?? null)}>
    <option value="">{value ? `${participantLabel(value)} (indisponível)` : "Selecione um modelo"}</option>
    {options.map((option, index) => <option key={option.label + index} value={index}>{option.label}</option>)}
  </select>;
}

function References({ items }: { items: readonly ChatReference[] }) {
  return items.length ? <ul className="chat-sent-references" aria-label="Contexto autorizado">
    {items.map((item, index) => <li className="chat-tag" key={index}>{chatReferenceLabel(item)}</li>)}
  </ul> : <p>Contexto autorizado: apenas o texto do pedido.</p>;
}

/** Plans of one conversation. State lives on the host, so reopening the page resumes from there. */
export function CoordinationPanel({ client, conversationId, version, onError }: {
  client: ControlRoomClient;
  conversationId: string;
  /** Changes when the composer creates a plan. */
  version: number;
  onError(message: string): void;
}) {
  const [items, setItems] = useState<CoordinationView[]>([]);
  const [providers, setProviders] = useState<readonly GroupCliProviderOption[]>([]);
  const [busy, setBusy] = useState(false);
  const [loadError, setLoadError] = useState("");
  // A response requested before an action must not overwrite the state the action returned.
  const generation = useRef(0);
  const active = items.some(inProgress);

  const load = useCallback(async () => {
    if (!client.listCoordinations) return;
    const started = generation.current;
    try {
      const next = await client.listCoordinations(conversationId);
      if (started === generation.current) { setItems(next); setLoadError(""); }
    } catch (error) {
      if (started === generation.current) setLoadError(error instanceof Error ? error.message : "Não foi possível carregar os planos.");
    }
  }, [client, conversationId]);

  useEffect(() => {
    generation.current += 1;
    void load();
    return () => { generation.current += 1; };
  }, [load, version]);
  useEffect(() => {
    if (!active) return;
    const timer = setInterval(() => void load(), refreshMs);
    return () => clearInterval(timer);
  }, [active, load]);
  const needsOptions = items.length > 0 && !active;
  useEffect(() => {
    if (!needsOptions) return;
    let alive = true;
    void client.getGroupChatOptions?.().then((options) => { if (alive) setProviders(options.cli?.providers ?? []); }).catch(() => undefined);
    return () => { alive = false; };
  }, [client, needsOptions]);

  async function act(operation: () => Promise<CoordinationView> | undefined) {
    if (busy) return;
    setBusy(true);
    try {
      const next = await operation();
      if (next) {
        generation.current += 1;
        setItems((current) => current.map((item) => item.id === next.id ? next : item));
      }
    } catch (error) {
      onError(error instanceof Error ? error.message : "Não foi possível concluir a ação.");
      await load();
    } finally { setBusy(false); }
  }

  if (!items.length) return loadError ? <p className="chat-note" role="status">{loadError}</p> : null;
  return <section className="coordination-list" aria-label="Planos de coordenação">
    {loadError && <p className="chat-note" role="status">{loadError}</p>}
    {items.map((item) => <CoordinationCard key={item.id} item={item} providers={providers} busy={busy}
      onSave={(plan, refreshContext) => act(() => client.saveCoordinationPlan?.(conversationId, item.id, { expectedRevision: item.revision, plan, ...(refreshContext ? { refreshContext } : {}) }))}
      onApprove={() => act(() => client.approveCoordination?.(conversationId, item.id, { revision: item.revision, confirmExternal: true }))}
      onCancel={(subtaskId) => act(() => client.cancelCoordination?.(conversationId, item.id, subtaskId))} />)}
  </section>;
}

function CoordinationCard({ item, providers, busy, onSave, onApprove, onCancel }: {
  item: CoordinationView;
  providers: readonly GroupCliProviderOption[];
  busy: boolean;
  onSave(plan: CoordinationPlan, refreshContext: boolean): void;
  onApprove(): void;
  onCancel(subtaskId?: string): void;
}) {
  const [revising, setRevising] = useState(false);
  useEffect(() => { setRevising(false); }, [item.revision, item.status]);
  const [latest, ...older] = item.runs;
  const showLatest = item.status === "running" || item.status === "finished";
  const previous = showLatest ? older : item.runs;
  return <article className="chat-card coordination-card" aria-label={`Coordenação: ${item.request.slice(0, 80)}`}>
    <div className="proposal-heading">
      <strong>Coordenação de modelos</strong>
      <span className="chat-tag">{showLatest && latest ? runLabel[latest.status] : statusLabel[item.status]}</span>
      <span className="chat-tag">Revisão {item.revision}</span>
    </div>
    <p className="task-request-text">{item.request}</p>
    <References items={item.references} />
    {item.notice && <p role="status">{item.notice}</p>}
    {item.status === "planning" && <p role="status">O coordenador está preparando um plano. Nenhuma subtarefa foi enviada.</p>}
    {(item.status === "draft" || revising) && <PlanEditor key={`${item.revision}-${item.status}`} item={item} providers={providers} busy={busy} onSave={onSave} onApprove={onApprove} />}
    {showLatest && latest && <RunDetails run={latest} busy={busy} onCancel={onCancel} />}
    {inProgress(item) && <div className="chat-card-actions">
      <small>Cancelar não desfaz o consumo de um pedido já recebido pelo provedor.</small>
      <button type="button" className="secondary" disabled={busy} onClick={() => onCancel()}>{item.status === "planning" ? "Cancelar planejamento" : "Cancelar coordenação"}</button>
    </div>}
    {item.status === "finished" && !revising && <div className="chat-card-actions">
      <button type="button" className="secondary" disabled={busy} onClick={() => setRevising(true)}>Preparar nova revisão</button>
    </div>}
    {previous.map((run) => <details key={run.id}><summary>Execução da revisão {run.revision}: {runLabel[run.status]}</summary><RunDetails run={run} busy={busy} /></details>)}
  </article>;
}

type DraftSubtask = Omit<CoordinationPlan["subtasks"][number], "criteria" | "participant"> & { criteria: string; participant: CoordinationParticipant | null };
const toDraft = (plan: CoordinationPlan): DraftSubtask[] => plan.subtasks.map((item) => ({ ...item, criteria: item.criteria.join("\n") }));
const criteriaOf = (text: string) => text.split("\n").map((line) => line.trim()).filter(Boolean);

function PlanEditor({ item, providers, busy, onSave, onApprove }: {
  item: CoordinationView;
  providers: readonly GroupCliProviderOption[];
  busy: boolean;
  onSave(plan: CoordinationPlan, refreshContext: boolean): void;
  onApprove(): void;
}) {
  const [coordinator, setCoordinator] = useState<CoordinationParticipant | null>(item.plan.coordinator);
  const [subtasks, setSubtasks] = useState(() => toDraft(item.plan));
  const [dirty, setDirty] = useState(false);
  const [consent, setConsent] = useState(false);
  const isEligible = (value: CoordinationParticipant | null) => Boolean(value) &&
    eligibleProviders(providers).some((provider) => provider.id === value!.provider && provider.models?.some((model) => model.id === value!.model));
  const eligible = isEligible(coordinator) && subtasks.every((subtask) => isEligible(subtask.participant));
  const complete = subtasks.every((subtask) => subtask.title.trim() && subtask.objective.trim() && subtask.scope.trim() && criteriaOf(subtask.criteria).length);
  const change = (next: DraftSubtask[]) => { setSubtasks(next); setDirty(true); setConsent(false); };
  const update = (id: string, patch: Partial<DraftSubtask>) => change(subtasks.map((subtask) => subtask.id === id ? { ...subtask, ...patch } : subtask));
  const recipients = [...new Set([...subtasks.map((subtask) => subtask.participant), coordinator].filter((value) => value !== null).map(participantLabel))];

  function save(refreshContext: boolean) {
    if (!coordinator) return;
    onSave({ coordinator, subtasks: subtasks.flatMap((subtask) => subtask.participant
      ? [{ ...subtask, criteria: criteriaOf(subtask.criteria), participant: subtask.participant }] : []) }, refreshContext);
  }
  function add() {
    let number = subtasks.length + 1;
    while (subtasks.some((subtask) => subtask.id === `s${number}`)) number += 1;
    change([...subtasks, { id: `s${number}`, title: "", objective: "", scope: "", criteria: "", dependsOn: [], participant: coordinator }]);
  }
  function remove(id: string) {
    change(subtasks.filter((subtask) => subtask.id !== id).map((subtask) => ({ ...subtask, dependsOn: subtask.dependsOn.filter((value) => value !== id) })));
  }

  return <div className="coordination-editor">
    <label>Coordenador e consolidação
      <ParticipantSelect label="Coordenador do plano" value={coordinator} providers={providers} disabled={busy}
        onChange={(next) => { setCoordinator(next); setDirty(true); setConsent(false); }} /></label>
    <ol>{subtasks.map((subtask, index) => {
      const number = index + 1;
      return <li key={subtask.id}><fieldset disabled={busy}>
        <legend>Subtarefa {number} <small>({subtask.id})</small></legend>
        <label>Título<input aria-label={`Título da subtarefa ${number}`} value={subtask.title} maxLength={120} onChange={(event) => update(subtask.id, { title: event.target.value })} /></label>
        <label>Participante<ParticipantSelect label={`Participante da subtarefa ${number}`} value={subtask.participant} providers={providers}
          onChange={(participant) => update(subtask.id, { participant })} /></label>
        <label>Objetivo<textarea aria-label={`Objetivo da subtarefa ${number}`} rows={2} maxLength={2000} value={subtask.objective} onChange={(event) => update(subtask.id, { objective: event.target.value })} /></label>
        <label>Escopo<textarea aria-label={`Escopo da subtarefa ${number}`} rows={2} maxLength={2000} value={subtask.scope} onChange={(event) => update(subtask.id, { scope: event.target.value })} /></label>
        <label>Critérios, um por linha (até 8)<textarea aria-label={`Critérios da subtarefa ${number}`} rows={2} value={subtask.criteria} onChange={(event) => update(subtask.id, { criteria: event.target.value })} /></label>
        {subtasks.length > 1 && <div role="group" aria-label={`Dependências da subtarefa ${number}`} className="coordination-dependencies"><span>Depende de</span>
          {subtasks.filter((other) => other.id !== subtask.id).map((other) => <label key={other.id}><input type="checkbox" checked={subtask.dependsOn.includes(other.id)}
            onChange={(event) => update(subtask.id, { dependsOn: event.target.checked ? [...subtask.dependsOn, other.id] : subtask.dependsOn.filter((id) => id !== other.id) })} /> {other.title || other.id}</label>)}
          <button type="button" className="text-button" aria-label={`Remover subtarefa ${number}`} onClick={() => remove(subtask.id)}>Remover</button>
        </div>}
      </fieldset></li>;
    })}</ol>
    {!eligible && <p role="status">Selecione participantes disponíveis em todas as subtarefas. Somente modelos com sessão de texto isolada são elegíveis.</p>}
    <div className="chat-card-actions">
      {subtasks.length < maxSubtasks && <button type="button" className="text-button" disabled={busy} onClick={add}>Adicionar subtarefa</button>}
      {item.references.length > 0 && <button type="button" className="text-button" disabled={busy || !eligible || !complete} onClick={() => save(true)}>Atualizar contexto e salvar</button>}
      <button type="button" className="secondary" disabled={busy || !eligible || !complete || (!dirty && item.status === "draft")} onClick={() => save(false)}>Salvar nova revisão</button>
    </div>
    {item.status === "draft" && <>
      <label className="chat-area-context"><input type="checkbox" checked={consent} disabled={busy || dirty || !eligible} onChange={(event) => setConsent(event.target.checked)} /> Aprovo
        a revisão {item.revision} e o envio do pedido, do contexto autorizado e das respostas das dependências para {recipients.join(", ")}. As respostas também vão ao coordenador. Pode haver consumo das assinaturas.</label>
      <div className="chat-card-actions">
        <small>{dirty ? "Salve a nova revisão antes de aprovar." : "Nenhuma subtarefa é enviada antes desta aprovação."}</small>
        <button type="button" className="primary" disabled={busy || dirty || !consent || !eligible} onClick={onApprove}>Aprovar revisão {item.revision} e executar</button>
      </div>
    </>}
  </div>;
}

function RunDetails({ run, busy, onCancel }: { run: CoordinationRun; busy: boolean; onCancel?: (subtaskId: string) => void }) {
  const subtaskOf = (id: string) => run.plan.subtasks.find((subtask) => subtask.id === id);
  const author = (id: string) => {
    const subtask = subtaskOf(id);
    return subtask ? `${subtask.title} (${participantLabel(subtask.participant)})` : id;
  };
  const done = run.results.filter((result) => result.status === "done").length;
  const { report } = run;
  return <div className="coordination-run">
    <p role="status">{done} de {run.results.length} subtarefas concluídas{run.status === "consolidating" ? ". O coordenador está consolidando as respostas." : "."}</p>
    {report && <section aria-label="Consolidação">
      <h3>Consolidação {report.author ? `por ${participantLabel(report.author)}` : "local"}</h3>
      {report.error && <p role="alert">{report.error}</p>}
      <p className="task-request-text">{report.summary}</p>
      <h4>Divergências</h4>
      {report.divergences.length ? <ul>{report.divergences.map((item, index) => <li key={index}><strong>{item.topic}</strong>
        <ul>{item.positions.map((entry, position) => <li key={position}>{author(entry.subtaskId)}: {entry.position}</li>)}</ul></li>)}</ul>
        : <p>{report.source === "model" ? "O coordenador não apontou divergências." : "As respostas não foram comparadas."}</p>}
      <h4>Critérios</h4>
      <ul>{report.criteria.map((item, index) => <li key={index}><strong>{criterionLabel[item.status]}:</strong> {item.criterion} <small>{author(item.subtaskId)}{item.note && `. ${item.note}`}</small></li>)}</ul>
      {report.source === "model" && <p>A avaliação dos critérios é do coordenador e se baseia somente nos textos recebidos.</p>}
      {report.gaps.length > 0 && <><h4>Sem resposta completa</h4><ul>{report.gaps.map((gap) =>
        <li key={gap.subtaskId}><strong>{resultLabel[gap.status]}:</strong> {author(gap.subtaskId)}. {gap.reason}</li>)}</ul></>}
    </section>}
    {run.results.map((result) => {
      const subtask = subtaskOf(result.subtaskId);
      const live = result.status === "running" || result.status === "pending";
      return <details key={result.subtaskId} open={result.status === "running"}>
        <summary>{author(result.subtaskId)}: {resultLabel[result.status]}</summary>
        {subtask && <p>{subtask.objective}</p>}
        {result.content && <p className="task-request-text">{result.content}</p>}
        {result.error && <p role="alert">{result.error}</p>}
        {live && onCancel && run.status === "running" && <button type="button" className="text-button" disabled={busy}
          aria-label={`Cancelar subtarefa ${subtask?.title ?? result.subtaskId}`} onClick={() => onCancel(result.subtaskId)}>Cancelar subtarefa</button>}
      </details>;
    })}
  </div>;
}
