import { useCallback, useEffect, useRef, useState } from "react";

import { AutonomySummary } from "./AutonomySummary.js";
import { chatReferenceLabel } from "./ChatReferences.js";
import { participantLabel, ReviewCard } from "./CoordinationReview.js";
import { PermissionCard } from "./ExecutionSession.js";
import { MemoryPicker, SuggestMemories, UsedMemories } from "./ProjectMemory.js";
import type { ChatReference } from "../services/chat-reference-types.js";
import { useProjectAreas } from "../services/project-areas.js";
import type {
  ControlRoomClient, CoordinationParticipant, CoordinationPlan, CoordinationReport, CoordinationResult, CoordinationRun, CoordinationView,
  CoordinationWrite, CoordinationWriteGrant, CoordinationWriteRecord, DecideCoordinationInput, ExecutionPermission, GroupCliProviderOption, MemoryRef, ProjectArea
} from "../services/contracts.js";
import "./coordination.css";

const refreshMs = 1_000;
const maxSubtasks = 6;
const inProgress = (item: CoordinationView) => item.status === "planning" || item.status === "running";
/** Reviewed files can change at any time, so finished reviews are checked again more slowly. */
const reviewRefreshMs = 5_000;
const hasReview = (item: CoordinationView) => item.runs.some((run) => run.results.some((result) => result.review?.status === "done"));
export const statusLabel: Record<CoordinationView["status"], string> = {
  planning: "Montando o plano", draft: "Aguardando sua aprovação", running: "Em execução", finished: "Encerrada"
};
export const runLabel: Record<CoordinationRun["status"], string> = {
  running: "Em execução", consolidating: "Consolidando", done: "Concluída", partial: "Concluída com ressalvas", failed: "Sem respostas", cancelled: "Cancelada", interrupted: "Interrompida"
};
export const resultLabel: Record<CoordinationResult["status"], string> = {
  pending: "Na fila", running: "Respondendo", done: "Concluída", failed: "Falhou", cancelled: "Cancelada", blocked: "Não iniciada", interrupted: "Interrompida", conflict: "Parada por conflito"
};
const editPolicyLabel: Record<CoordinationWrite["editPolicy"], string> = { scope: "Editar no escopo aprovado", review: "Perguntar antes de cada escrita" };
const fileLabel: Record<CoordinationWriteRecord["files"][number]["kind"], string> = { created: "Criado", modified: "Alterado", deleted: "Removido" };
const pathLabel = (path: string) => path === "." ? "toda a Área" : path;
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
export function CoordinationPanel({ client, conversationId, projectId, areaId, version, onError }: {
  client: ControlRoomClient;
  conversationId: string;
  /** Needed to offer write subtasks. */
  projectId?: string | undefined;
  /** An Area conversation can only write in its own Area. */
  areaId?: string | undefined;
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
  const areas = (useProjectAreas(client, items.length ? projectId : undefined)?.areas ?? []).filter((area) => !areaId || area.id === areaId);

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
  const reviewed = items.some(hasReview);
  useEffect(() => {
    if (!active && !reviewed) return;
    const timer = setInterval(() => void load(), active ? refreshMs : reviewRefreshMs);
    return () => clearInterval(timer);
  }, [active, reviewed, load]);
  // A link from the orchestration panel names one card. It is brought into view once, not on every refresh.
  const located = useRef(false);
  useEffect(() => {
    if (located.current || !items.length) return;
    located.current = true;
    const id = new URLSearchParams(window.location.hash.split("?")[1]).get("coordination");
    const card = id ? document.getElementById(`coordination-${id}`) : null;
    card?.focus({ preventScroll: true });
    card?.scrollIntoView?.({ block: "start" });
  }, [items]);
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
    {items.map((item) => <CoordinationCard key={item.id} item={item} providers={providers} busy={busy} client={client} projectId={projectId} areaId={areaId} areas={areas} onError={onError}
      onSave={(plan, refreshContext, memories) => act(() => client.saveCoordinationPlan?.(conversationId, item.id, { expectedRevision: item.revision, plan,
        ...(refreshContext ? { refreshContext } : {}), ...(memories ? { memories } : {}) }))}
      onApprove={() => act(() => client.approveCoordination?.(conversationId, item.id, { revision: item.revision, confirmExternal: true, ...(item.grants?.length ? { confirmWrites: true as const } : {}),
        ...(item.plan.subtasks.some((subtask) => subtask.reviewer) ? { confirmReviews: true as const } : {}) }))}
      onDecide={(input) => act(() => client.decideCoordination?.(conversationId, item.id, input))}
      onCancel={(subtaskId) => act(() => client.cancelCoordination?.(conversationId, item.id, subtaskId))} />)}
  </section>;
}

/** What a run needs to show writes: pending permissions and the way to the Area's Git view. */
interface WriteContext { client: ControlRoomClient; projectId: string | undefined; onError(message: string): void }

/** `memories` is sent only when the selection changed. */
type SavePlan = (plan: CoordinationPlan, refreshContext: boolean, memories?: MemoryRef[]) => void;

function CoordinationCard({ item, providers, busy, client, projectId, areaId, areas, onError, onSave, onApprove, onDecide, onCancel }: WriteContext & {
  item: CoordinationView;
  providers: readonly GroupCliProviderOption[];
  areaId: string | undefined;
  areas: readonly ProjectArea[];
  busy: boolean;
  onSave: SavePlan;
  onApprove(): void;
  onDecide(input: DecideCoordinationInput): void;
  onCancel(subtaskId?: string): void;
}) {
  const decide = inProgress(item) ? undefined : onDecide;
  const [revising, setRevising] = useState(false);
  useEffect(() => { setRevising(false); }, [item.revision, item.status]);
  const [latest, ...older] = item.runs;
  const showLatest = item.status === "running" || item.status === "finished";
  const previous = showLatest ? older : item.runs;
  const writes: WriteContext = { client, projectId, onError };
  return <article id={`coordination-${item.id}`} tabIndex={-1} className="chat-card coordination-card" aria-label={`Coordenação: ${item.request.slice(0, 80)}`}>
    <div className="proposal-heading">
      <strong>Coordenação de modelos</strong>
      <span className="chat-tag">{showLatest && latest ? runLabel[latest.status] : statusLabel[item.status]}</span>
      <span className="chat-tag">Revisão {item.revision}</span>
    </div>
    <p className="task-request-text">{item.request}</p>
    <References items={item.references} />
    <UsedMemories title="Memórias enviadas ao coordenador no planejamento" items={item.planningMemories} />
    {item.notice && <p role="status">{item.notice}</p>}
    {item.status === "planning" && <p role="status">O coordenador está preparando um plano. Nenhuma subtarefa foi enviada.</p>}
    {(item.status === "draft" || revising) && <PlanEditor key={`${item.revision}-${item.status}`} item={item} client={client} projectId={projectId} areaId={areaId} providers={providers} areas={areas} busy={busy} onSave={onSave} onApprove={onApprove} />}
    {showLatest && latest && <RunDetails run={latest} conversationId={item.conversationId} busy={busy} writes={writes} onDecide={decide} onCancel={onCancel} />}
    {inProgress(item) && <div className="chat-card-actions">
      <small>Cancelar não desfaz o consumo de um pedido já recebido pelo provedor.</small>
      <button type="button" className="secondary" disabled={busy} onClick={() => onCancel()}>{item.status === "planning" ? "Cancelar planejamento" : "Cancelar coordenação"}</button>
    </div>}
    {item.status === "finished" && !revising && <div className="chat-card-actions">
      <button type="button" className="secondary" disabled={busy} onClick={() => setRevising(true)}>Preparar nova revisão</button>
    </div>}
    {previous.map((run) => <details key={run.id}><summary>Execução da revisão {run.revision}: {runLabel[run.status]}</summary><RunDetails run={run} conversationId={item.conversationId} busy={busy} writes={writes} onDecide={decide} /></details>)}
  </article>;
}

type DraftWrite = Omit<CoordinationWrite, "paths"> & { paths: string };
type DraftSubtask = Omit<CoordinationPlan["subtasks"][number], "criteria" | "participant" | "write" | "reviewer"> & {
  criteria: string; participant: CoordinationParticipant | null; write: DraftWrite | null;
  /** null: no review. "choose": review requested, model still missing. */
  reviewer: CoordinationParticipant | "choose" | null;
};
const same = (left: CoordinationParticipant | null, right: CoordinationParticipant | null) => left?.provider === right?.provider && left?.model === right?.model;
const toDraft = (plan: CoordinationPlan): DraftSubtask[] => plan.subtasks.map(({ write, reviewer, ...item }) => ({ ...item, reviewer: reviewer ?? null, criteria: item.criteria.join("\n"),
  write: write ? { ...write, paths: write.paths.join("\n") } : null }));
const linesOf = (text: string) => text.split("\n").map((line) => line.trim()).filter(Boolean);

/** Opt-in of one subtask: Area, relative paths and how each write is approved. */
function WriteOptions({ number, value, areas, onChange }: { number: number; value: DraftWrite | null; areas: readonly ProjectArea[]; onChange(next: DraftWrite | null): void }) {
  if (!value && !areas.length) return null;
  return <div role="group" aria-label={`Escrita da subtarefa ${number}`} className="coordination-write">
    <label className="coordination-toggle"><input type="checkbox" aria-label={`Permitir que a subtarefa ${number} edite arquivos`} checked={value !== null}
      onChange={(event) => onChange(event.target.checked ? { areaId: areas[0]?.id ?? "", paths: "", editPolicy: "review" } : null)} /> Permitir que esta subtarefa edite arquivos</label>
    {value && <>
      <label>Área<select aria-label={`Área da subtarefa ${number}`} value={areas.some((area) => area.id === value.areaId) ? value.areaId : ""} onChange={(event) => onChange({ ...value, areaId: event.target.value })}>
        {!areas.some((area) => area.id === value.areaId) && <option value="">Selecione uma Área</option>}
        {areas.map((area) => <option key={area.id} value={area.id}>{area.name} · {area.path}</option>)}
      </select></label>
      <label>Autorização<select aria-label={`Autorização de escrita da subtarefa ${number}`} value={value.editPolicy} onChange={(event) => onChange({ ...value, editPolicy: event.target.value === "scope" ? "scope" : "review" })}>
        <option value="review">{editPolicyLabel.review}</option><option value="scope">{editPolicyLabel.scope}</option>
      </select></label>
      <label>Arquivos ou pastas, um por linha<textarea aria-label={`Caminhos de escrita da subtarefa ${number}`} rows={2} value={value.paths} placeholder={"componentes\nindex.ts"}
        onChange={(event) => onChange({ ...value, paths: event.target.value })} /><small>Relativos à Área, até 20. Use . para a Área inteira.</small></label>
    </>}
  </div>;
}

/** Opt-in review of a write subtask. The executor's own model is not offered. */
function ReviewOptions({ number, subtask, providers, onChange }: {
  number: number; subtask: DraftSubtask; providers: readonly GroupCliProviderOption[]; onChange(next: DraftSubtask["reviewer"]): void;
}) {
  const { reviewer, participant } = subtask;
  const others = providers.map((provider) => ({ ...provider, models: (provider.models ?? []).filter((model) => !same({ provider: provider.id, model: model.id }, participant)) }));
  return <div role="group" aria-label={`Revisão da subtarefa ${number}`} className="coordination-write">
    <label className="coordination-toggle"><input type="checkbox" aria-label={`Revisar o diff da subtarefa ${number} com outro modelo`} checked={reviewer !== null}
      onChange={(event) => onChange(event.target.checked ? "choose" : null)} /> Revisar o diff com outro modelo</label>
    {reviewer !== null && <label>Revisor<ParticipantSelect label={`Revisor da subtarefa ${number}`} value={reviewer === "choose" ? null : reviewer} providers={others}
      onChange={(next) => onChange(next ?? "choose")} /><small>Recebe somente o diff desta subtarefa e o relato de testes, sem ferramentas.</small></label>}
  </div>;
}

function GrantList({ grants, plan }: { grants: readonly CoordinationWriteGrant[]; plan: CoordinationPlan }) {
  return <section aria-label="Escopos de escrita desta revisão">
    <h3>Escopos de escrita desta revisão</h3>
    <ul>{grants.map((grant) => <li key={grant.subtaskId}>
      <strong>{plan.subtasks.find((subtask) => subtask.id === grant.subtaskId)?.title ?? grant.subtaskId}</strong>: {grant.areaName} (<code>{grant.folder}</code>)
      <ul>{grant.paths.map((path) => <li key={path}><code>{pathLabel(path)}</code></li>)}</ul>
      <p>{editPolicyLabel[grant.editPolicy]}. {grant.fileCount} arquivo(s) existente(s) conferido(s).</p>
      <AutonomySummary policy={grant.policy} review={grant.editPolicy === "review"} />
    </li>)}</ul>
  </section>;
}

function PlanEditor({ item, client, projectId, areaId, providers, areas, busy, onSave, onApprove }: {
  item: CoordinationView;
  client: ControlRoomClient;
  projectId: string | undefined;
  areaId: string | undefined;
  providers: readonly GroupCliProviderOption[];
  areas: readonly ProjectArea[];
  busy: boolean;
  onSave: SavePlan;
  onApprove(): void;
}) {
  const [coordinator, setCoordinator] = useState<CoordinationParticipant | null>(item.plan.coordinator);
  const [subtasks, setSubtasks] = useState(() => toDraft(item.plan));
  const [memories, setMemories] = useState<MemoryRef[]>(() => (item.memories ?? []).map(({ id, version }) => ({ id, version })));
  const [memoriesChanged, setMemoriesChanged] = useState(false);
  const [dirty, setDirty] = useState(false);
  const [consent, setConsent] = useState(false);
  const [writeConsent, setWriteConsent] = useState(false);
  const [reviewConsent, setReviewConsent] = useState(false);
  const reviews = item.plan.subtasks.flatMap((subtask) => subtask.reviewer ? [{ title: subtask.title, reviewer: subtask.reviewer }] : []);
  const grants = item.grants ?? [];
  const writes = subtasks.some((subtask) => subtask.write);
  const isEligible = (value: CoordinationParticipant | null) => Boolean(value) &&
    eligibleProviders(providers).some((provider) => provider.id === value!.provider && provider.models?.some((model) => model.id === value!.model));
  const eligible = isEligible(coordinator) && subtasks.every((subtask) => isEligible(subtask.participant) &&
    (!subtask.write || subtask.reviewer === null || (subtask.reviewer !== "choose" && isEligible(subtask.reviewer) && !same(subtask.reviewer, subtask.participant))));
  const complete = subtasks.every((subtask) => subtask.title.trim() && subtask.objective.trim() && subtask.scope.trim() && linesOf(subtask.criteria).length
    && (!subtask.write || (subtask.write.areaId && linesOf(subtask.write.paths).length)));
  const touch = () => { setDirty(true); setConsent(false); setWriteConsent(false); setReviewConsent(false); };
  const change = (next: DraftSubtask[]) => { setSubtasks(next); touch(); };
  const update = (id: string, patch: Partial<DraftSubtask>) => change(subtasks.map((subtask) => subtask.id === id ? { ...subtask, ...patch } : subtask));
  const recipients = [...new Set([...subtasks.map((subtask) => subtask.participant), coordinator].filter((value) => value !== null).map(participantLabel))];

  function save(refreshContext: boolean) {
    if (!coordinator) return;
    onSave({ coordinator, subtasks: subtasks.flatMap(({ write, reviewer, participant, ...subtask }) => participant
      ? [{ ...subtask, criteria: linesOf(subtask.criteria), participant, ...(write ? { write: { ...write, paths: linesOf(write.paths) } } : {}),
        ...(write && reviewer !== null && reviewer !== "choose" ? { reviewer } : {}) }] : []) }, refreshContext, memoriesChanged ? memories : undefined);
  }
  function add() {
    let number = subtasks.length + 1;
    while (subtasks.some((subtask) => subtask.id === `s${number}`)) number += 1;
    change([...subtasks, { id: `s${number}`, title: "", objective: "", scope: "", criteria: "", dependsOn: [], participant: coordinator, write: null, reviewer: null }]);
  }
  function remove(id: string) {
    change(subtasks.filter((subtask) => subtask.id !== id).map((subtask) => ({ ...subtask, dependsOn: subtask.dependsOn.filter((value) => value !== id) })));
  }

  return <div className="coordination-editor">
    <label>Coordenador e consolidação
      <ParticipantSelect label="Coordenador do plano" value={coordinator} providers={providers} disabled={busy}
        onChange={(next) => { setCoordinator(next); touch(); }} /></label>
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
        <WriteOptions number={number} value={subtask.write} areas={areas} onChange={(write) => update(subtask.id, write ? { write } : { write, reviewer: null })} />
        {subtask.write && <ReviewOptions number={number} subtask={subtask} providers={providers} onChange={(reviewer) => update(subtask.id, { reviewer })} />}
        {subtasks.length > 1 && <div role="group" aria-label={`Dependências da subtarefa ${number}`} className="coordination-dependencies"><span>Depende de</span>
          {subtasks.filter((other) => other.id !== subtask.id).map((other) => <label key={other.id}><input type="checkbox" checked={subtask.dependsOn.includes(other.id)}
            onChange={(event) => update(subtask.id, { dependsOn: event.target.checked ? [...subtask.dependsOn, other.id] : subtask.dependsOn.filter((id) => id !== other.id) })} /> {other.title || other.id}</label>)}
          <button type="button" className="text-button" aria-label={`Remover subtarefa ${number}`} onClick={() => remove(subtask.id)}>Remover</button>
        </div>}
      </fieldset></li>;
    })}</ol>
    {projectId && <MemoryPicker client={client} projectId={projectId} areaId={areaId ?? null} selected={memories} disabled={busy}
      onChange={(next) => { setMemories(next); setMemoriesChanged(true); touch(); }} />}
    {!dirty && <UsedMemories title="Memórias desta revisão" items={item.memories} />}
    {!eligible && <p role="status">Selecione participantes disponíveis em todas as subtarefas. O revisor deve ser diferente do executor. Somente modelos com sessão de texto isolada são elegíveis.</p>}
    <div className="chat-card-actions">
      {subtasks.length < maxSubtasks && <button type="button" className="text-button" disabled={busy} onClick={add}>Adicionar subtarefa</button>}
      {(item.references.length > 0 || writes) && <button type="button" className="text-button" disabled={busy || !eligible || !complete} onClick={() => save(true)}>{writes ? "Atualizar contexto e escopos e salvar" : "Atualizar contexto e salvar"}</button>}
      <button type="button" className="secondary" disabled={busy || !eligible || !complete || (!dirty && item.status === "draft")} onClick={() => save(false)}>Salvar nova revisão</button>
    </div>
    {item.status === "draft" && <>
      {grants.length > 0 && !dirty && <GrantList grants={grants} plan={item.plan} />}
      <label className="chat-area-context"><input type="checkbox" checked={consent} disabled={busy || dirty || !eligible} onChange={(event) => setConsent(event.target.checked)} /> Aprovo
        a revisão {item.revision} e o envio do pedido, do contexto autorizado{memories.length > 0 && `, de ${memories.length} memória(s) selecionada(s)`} e das respostas das dependências para {recipients.join(", ")}. As respostas também vão ao coordenador. Pode haver consumo das assinaturas.</label>
      {grants.length > 0 && <label className="chat-area-context"><input type="checkbox" checked={writeConsent} disabled={busy || dirty || !eligible} onChange={(event) => setWriteConsent(event.target.checked)} /> Autorizo
        a escrita somente nos escopos acima, com as políticas apresentadas. As edições são feitas direto na pasta da Área, sem worktree, mesmo que o projeto use uma por tarefa. Nada é publicado.</label>}
      {reviews.length > 0 && !dirty && <section aria-label="Revisões desta revisão do plano"><h3>Envio de diff para revisão</h3>
        <ul>{reviews.map(({ title, reviewer }, index) => <li key={index}><strong>{title}</strong>: {participantLabel(reviewer)}</li>)}</ul></section>}
      {reviews.length > 0 && <label className="chat-area-context"><input type="checkbox" checked={reviewConsent} disabled={busy || dirty || !eligible} onChange={(event) => setReviewConsent(event.target.checked)} /> Autorizo
        o envio do diff da Área produzido por essas subtarefas aos revisores acima, com até três linhas vizinhas de cada mudança e o relato de testes do executor. O parecer também vai ao coordenador. Arquivos bloqueados ou com aparência de segredo não são enviados.</label>}
      <div className="chat-card-actions">
        <small>{dirty ? "Salve a nova revisão antes de aprovar." : "Nenhuma subtarefa é enviada antes desta aprovação."}</small>
        <button type="button" className="primary" disabled={busy || dirty || !consent || (grants.length > 0 && !writeConsent) || (reviews.length > 0 && !reviewConsent) || !eligible} onClick={onApprove}>Aprovar revisão {item.revision} e executar</button>
      </div>
    </>}
  </div>;
}

/** Area tasks are not in the general inbox, so their questions are answered here. */
function WritePermissions({ client, executionId, onError }: { client: ControlRoomClient; executionId: string; onError(message: string): void }) {
  const [permissions, setPermissions] = useState<ExecutionPermission[]>([]);
  const [busy, setBusy] = useState(false);
  const [version, setVersion] = useState(0);
  useEffect(() => {
    let alive = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    async function poll() {
      const detail = await client.getExecutionDetail(executionId).catch(() => null);
      if (!alive) return;
      if (detail) setPermissions((detail.permissions ?? []).filter((permission) => permission.status === "pending"));
      timer = setTimeout(() => void poll(), refreshMs);
    }
    void poll();
    return () => { alive = false; clearTimeout(timer); };
  }, [client, executionId, version]);
  async function choose(permissionId: string, optionId: string) {
    setBusy(true);
    try { await client.respondPermission(executionId, permissionId, optionId); }
    catch (error) { onError(error instanceof Error ? error.message : "Não foi possível responder à permissão."); }
    finally { setBusy(false); setVersion((value) => value + 1); }
  }
  return <>{permissions.map((permission) => <PermissionCard key={permission.id} permission={permission} busy={busy} onChoose={(optionId) => void choose(permission.id, optionId)} />)}</>;
}

function WriteDetails({ record, live, client, projectId, onError }: WriteContext & { record: CoordinationWriteRecord; live: boolean }) {
  return <section aria-label="Escrita na Área">
    {live && record.executionId && <WritePermissions client={client} executionId={record.executionId} onError={onError} />}
    {record.conflicts.length > 0 && <div role="alert"><strong>Mudanças não autorizadas encontradas</strong>
      <ul>{record.conflicts.map((item) => <li key={item.path}><code>{pathLabel(item.path)}</code>: {item.reason}</li>)}</ul></div>}
    <h4>Arquivos afetados</h4>
    {record.files.length ? <ul>{record.files.map((file) => <li key={file.path}>{fileLabel[file.kind]}: <code>{file.path}</code></li>)}</ul>
      : <p>{live ? "Nenhum arquivo alterado até agora." : "Nenhum arquivo alterado por escritas autorizadas."}</p>}
    <details><summary>Providências ({record.steps.length})</summary><ol>{record.steps.map((step, index) => <li key={index}>
      <time dateTime={step.at}>{new Date(step.at).toLocaleTimeString("pt-BR")}</time> {step.text}</li>)}</ol></details>
    {projectId && <a className="text-button" href={`#/git?project=${encodeURIComponent(projectId)}&area=${encodeURIComponent(record.areaId)}`}>Revisar na Central Git</a>}
  </section>;
}

function RunDetails({ run, conversationId, busy, writes, onDecide, onCancel }: { run: CoordinationRun; conversationId: string; busy: boolean; writes: WriteContext;
  onDecide?: ((input: DecideCoordinationInput) => void) | undefined; onCancel?: (subtaskId: string) => void }) {
  const subtaskOf = (id: string) => run.plan.subtasks.find((subtask) => subtask.id === id);
  const author = (id: string) => {
    const subtask = subtaskOf(id);
    return subtask ? `${subtask.title} (${participantLabel(subtask.participant)})` : id;
  };
  const done = run.results.filter((result) => result.status === "done").length;
  const { report } = run;
  const reviews = run.results.flatMap(({ subtaskId, review }) => {
    const subtask = subtaskOf(subtaskId);
    return review && subtask ? [{ subtask, review }] : [];
  });
  const reviewer = (id: string) => {
    const found = reviews.find(({ subtask }) => subtask.id === id);
    return found ? `Revisor de ${found.subtask.title} (${participantLabel(found.review.reviewer)})` : id;
  };
  return <div className="coordination-run">
    <p role="status">{done} de {run.results.length} subtarefas concluídas{run.status === "consolidating" ? ". O coordenador está consolidando as respostas." : "."}</p>
    <UsedMemories title="Memórias usadas" items={run.memories} />
    {done > 0 && writes.projectId && run.status !== "running" && run.status !== "consolidating" &&
      <SuggestMemories client={writes.client} conversationId={conversationId} coordinationId={run.coordinationId} runId={run.id} projectId={writes.projectId} onError={writes.onError} />}
    {report && <section aria-label="Consolidação">
      <h3>Consolidação {report.author ? `por ${participantLabel(report.author)}` : "local"}</h3>
      {report.error && <p role="alert">{report.error}</p>}
      <p className="task-request-text">{report.summary}</p>
      <h4>Divergências</h4>
      {report.divergences.length ? <ul>{report.divergences.map((item, index) => <li key={index}><strong>{item.topic}</strong>
        <ul>{item.positions.map((entry, position) => <li key={position}>{entry.review ? reviewer(entry.subtaskId) : author(entry.subtaskId)}: {entry.position}</li>)}</ul></li>)}</ul>
        : <p>{report.source === "model" ? "O coordenador não apontou divergências." : "As respostas não foram comparadas."}</p>}
      <h4>Critérios</h4>
      <ul>{report.criteria.map((item, index) => <li key={index}><strong>{criterionLabel[item.status]}:</strong> {item.criterion} <small>{author(item.subtaskId)}{item.note && `. ${item.note}`}</small></li>)}</ul>
      {report.source === "model" && <p>A avaliação dos critérios é do coordenador e se baseia somente nos textos recebidos.</p>}
      {report.gaps.length > 0 && <><h4>Sem resposta completa</h4><ul>{report.gaps.map((gap) =>
        <li key={gap.subtaskId}><strong>{resultLabel[gap.status]}:</strong> {author(gap.subtaskId)}. {gap.reason}</li>)}</ul></>}
    </section>}
    {reviews.length > 0 && <section aria-label="Revisão cruzada">
      <h3>Revisão cruzada</h3>
      {reviews.map(({ subtask, review }) => <ReviewCard key={subtask.id} title={subtask.title} executor={subtask.participant} review={review} busy={busy}
        onDecide={onDecide && ((input) => onDecide({ runId: run.id, subtaskId: subtask.id, ...input }))}
        onCancel={onCancel && run.status === "running" ? () => onCancel(subtask.id) : undefined} />)}
    </section>}
    {run.results.map((result) => {
      const subtask = subtaskOf(result.subtaskId);
      const live = result.status === "running" || result.status === "pending";
      return <details key={result.subtaskId} open={result.status === "running"}>
        <summary>{author(result.subtaskId)}: {result.write && result.status === "running" ? "Editando" : resultLabel[result.status]}</summary>
        {subtask && <p>{subtask.objective}</p>}
        {result.content && <p className="task-request-text">{result.content}</p>}
        {result.error && <p role="alert">{result.error}</p>}
        {result.write && <WriteDetails record={result.write} live={result.status === "running"} {...writes} />}
        {live && onCancel && run.status === "running" && <button type="button" className="text-button" disabled={busy}
          aria-label={`Cancelar subtarefa ${subtask?.title ?? result.subtaskId}`} onClick={() => onCancel(result.subtaskId)}>Cancelar subtarefa</button>}
      </details>;
    })}
  </div>;
}
