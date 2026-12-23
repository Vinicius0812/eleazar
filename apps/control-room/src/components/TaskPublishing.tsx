import { useEffect, useRef, useState, type FormEvent } from "react";
import { GitBranch, GitPullRequest, RefreshCw, ShieldQuestion } from "lucide-react";

import type { ControlRoomClient, OperationChoice, CommitFileGroup, OutboundActionInput, OutboundActionKind, Task, TaskOutboundAction, TaskPullRequest } from "../services/contracts.js";
import type { CommitSuggestion } from "../../../../src/core/commit-message.js";
import { CommitAssistant } from "./CommitAssistant.js";

const kindLabel: Record<OutboundActionKind, string> = { commit: "Commit", push: "Enviar branch", pull_request: "Abrir pull request" };
type Draft = OutboundActionKind | "all";
const stateLabel: Record<TaskPullRequest["state"], string> = { open: "aberto", closed: "fechado", merged: "mesclado" };
const reviewLabel: Record<NonNullable<TaskPullRequest["reviewDecision"]>, string> = { approved: "aprovado", changes_requested: "alterações solicitadas", review_required: "revisão pendente" };
const statusLabel: Record<TaskOutboundAction["status"], string> = { pending: "Aguardando aprovação", running: "Executando", completed: "Concluída", failed: "Falhou", rejected: "Rejeitada" };

/**
 * Commit, push and pull request of a task. The screen that shows what will happen (files, message,
 * branch and remote) is the approval: its button runs the action, and the host still records it.
 * The same layout serves a separate copy and the project's own folder; only the warnings differ.
 */
export function TaskPublishing({ task, actions, pullRequests = [], busy, locked, onRequest, onDecide, onRemoveWorktree, onRefreshPullRequests, onSuggest, suggestionClient, onDeliver, loadChangedFiles, files, direct = false, pushDisabled = false, pushRemote = "origin" }: {
  task: Task;
  actions: TaskOutboundAction[];
  pullRequests?: TaskPullRequest[];
  busy: boolean;
  /** True while the agent is working: nothing may leave the worktree mid-turn. */
  locked: boolean;
  /** Runs the action the operator just reviewed. */
  onRequest(input: OutboundActionInput): void;
  /** "Commit, enviar e abrir PR": the three steps after one review. */
  onDeliver?(input: { commit: { title: string; body: string; filesByDirectory: Record<string, string[]> }; pullRequest: { title: string; body?: string } }): void;
  /** Changed files of the task's copy, shown on the commit review. */
  loadChangedFiles?(): Promise<CommitFileGroup[]>;
  /** Files already chosen by the operator (in the project's own folder). */
  files?: CommitFileGroup[];
  onDecide(actionId: string, decision: "approve" | "reject"): void;
  onRemoveWorktree(): void;
  onRefreshPullRequests?(): void;
  suggestionClient?: ControlRoomClient;
  onSuggest?(choice?: OperationChoice): Promise<CommitSuggestion>;
  direct?: boolean;
  pushDisabled?: boolean;
  pushRemote?: string | null;
}) {
  const [draft, setDraft] = useState<Draft | null>(null);
  const opened = useRef(false);
  const [loaded, setLoaded] = useState<CommitFileGroup[]>();
  const [excluded, setExcluded] = useState(new Set<string>());
  const [refresh, setRefresh] = useState(0);
  const [reading, setReading] = useState(Boolean(loadChangedFiles));
  const [fileError, setFileError] = useState(false);
  const [prTitle, setPrTitle] = useState("");
  const [prBody, setPrBody] = useState("");
  const revision = actions.map((action) => `${action.id}:${action.status}`).join(",");
  useEffect(() => {
    if (locked || !loadChangedFiles) return;
    let alive = true;
    setReading(true);
    loadChangedFiles().then((items) => {
      if (alive) { setLoaded(items); setFileError(false); }
    }, () => { if (alive) setFileError(true); }).finally(() => { if (alive) setReading(false); });
    return () => { alive = false; };
  }, [refresh, locked, revision]);
  const [dismissedPush, setDismissedPush] = useState<string | null>(null);
  const pending = actions.find((action) => action.status === "pending");
  const latest = actions.find((action) => action.status !== "pending");
  const approval = useRef<HTMLDivElement>(null);
  const pushOffer = useRef<HTMLDivElement>(null);
  const groups = files ?? loaded;
  const entries = groups?.flatMap((group) => group.files.map((path) => ({ path, group, key: JSON.stringify([group.directoryId, path]) }))) ?? [];
  const listKey = JSON.stringify(entries.map(({ key }) => key));
  useEffect(() => {
    setExcluded((current) => new Set(entries.filter(({ key }) => current.has(key)).map(({ key }) => key)));
  }, [listKey]);
  const selected = entries.filter(({ key }) => !excluded.has(key));
  const allSelected = entries.length > 0 && selected.length === entries.length;
  const mixed = selected.length > 0 && !allSelected;
  const selection = Object.fromEntries((groups ?? []).map(({ directoryId }) => [directoryId, selected.filter(({ group }) => group.directoryId === directoryId).map(({ path }) => path)]));
  const cannotCommit = busy || locked || reading || fileError || selected.length === 0;
  useEffect(() => {
    if (locked || opened.current) return;
    if (pending || latest?.status === "running") { opened.current = true; return; }
    if (!entries.length) return;
    opened.current = true;
    setDraft("commit");
  }, [locked, pending?.id, latest?.status, entries.length]);
  useEffect(() => { if (pending) { setDraft(null); approval.current?.focus(); } }, [pending?.id]);
  useEffect(() => { if (!pending && !draft) pushOffer.current?.focus(); }, [latest?.id, latest?.status, pending?.id, draft]);

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!draft) return;
    const fields = new FormData(event.currentTarget);
    const title = String(fields.get("title") ?? "").trim();
    const body = String(fields.get("body") ?? "").trim();
    if (draft === "all") return;
    onRequest({ kind: draft, ...(title ? { title } : {}), ...(body ? { body } : {}) });
    setDraft(null);
  }
  const deliverFields = <fieldset className="deliver-pull-request">
    <legend>Pull request</legend>
    <label>Título do pull request<input value={prTitle} required maxLength={200} onChange={(event) => setPrTitle(event.target.value)} /></label>
    <label>Descrição (opcional)<textarea value={prBody} rows={3} onChange={(event) => setPrBody(event.target.value)} /></label>
    <p>Depois do commit, a branch <code>{task.branch}</code> vai para <code>{pushRemote ?? "origin não configurado"}</code> e o pull request é aberto. O merge continua com você, no GitHub.</p>
  </fieldset>;

  return (
    <article className="task-turn task-publishing" aria-labelledby="task-publishing-title">
      <div className="task-turn-heading">
        <GitBranch size={16} aria-hidden="true" />
        <h2 id="task-publishing-title">Entregar</h2>
      </div>
      <p className="task-publishing-branch">{direct ? "Branch atual da pasta" : "Branch da tarefa"}: <code>{task.branch}</code></p>
      {pullRequests.map((pullRequest) => (
        <div key={pullRequest.directoryId} className="task-pull-request">
          <GitPullRequest size={15} aria-hidden="true" />
          <a href={pullRequest.url} target="_blank" rel="noreferrer">#{pullRequest.number} {pullRequest.title}</a>
          <span>{pullRequest.isDraft && pullRequest.state === "open" ? "rascunho" : stateLabel[pullRequest.state]}</span>
          {pullRequest.checks.total > 0 && <span>{pullRequest.checks.passed}/{pullRequest.checks.total} checks{pullRequest.checks.failed ? ` · falhou: ${pullRequest.checks.failing.join(", ")}` : ""}</span>}
          {pullRequest.reviewDecision && <span>{reviewLabel[pullRequest.reviewDecision]}</span>}
          {pullRequest.mergeable === "conflicting" && <span>conflito de merge</span>}
        </div>
      ))}
      {onRefreshPullRequests && <button className="text-button task-pull-request-refresh" disabled={busy} onClick={onRefreshPullRequests}><RefreshCw size={13} aria-hidden="true" /> Atualizar pull request</button>}
      {!pending && loadChangedFiles && <button type="button" className="secondary" disabled={busy || locked || reading} onClick={() => setRefresh((value) => value + 1)}>Atualizar arquivos</button>}
      {!pending && reading && !locked && <p role="status">Lendo arquivos alterados…</p>}
      {!pending && fileError && <p role="alert">Não foi possível carregar os arquivos. Atualize a lista e tente novamente.</p>}
      {!pending && groups && <fieldset className="direct-publication-files" disabled={busy || locked || reading || fileError}>
        <legend>Arquivos para este commit <span>{selected.length} de {entries.length} arquivos selecionados</span></legend>
        {entries.length ? <>
          <label><input type="checkbox" checked={allSelected} ref={(node) => { if (node) node.indeterminate = mixed; }} onChange={() => setExcluded(new Set(allSelected ? entries.map(({ key }) => key) : []))} /> Selecionar todos</label>
          {entries.map(({ path, group, key }) => <label key={key} className={excluded.has(key) ? undefined : "is-selected"}>
            <input type="checkbox" checked={!excluded.has(key)} onChange={(event) => {
              const checked = event.target.checked;
              setExcluded((current) => {
                const next = new Set(current);
                if (checked) next.delete(key); else next.add(key);
                return next;
              });
            }} /><code>{groups.length > 1 ? `${group.directoryName}/${path}` : path}</code>
          </label>)}
        </> : <p className="direct-publication-empty">Nenhum arquivo alterado.</p>}
      </fieldset>}
      {pending ? (
        <div ref={approval} tabIndex={-1} className="permission-card" role="group" aria-label={`Aprovação: ${kindLabel[pending.kind]}`}>
          <span className="approval-label"><ShieldQuestion size={14} aria-hidden="true" /> ENTREGA AGUARDANDO SUA APROVAÇÃO</span>
          <h4>{kindLabel[pending.kind]}{pending.title ? `: ${pending.title}` : ""}</h4>
          {pending.body && <p className="commit-preview">{pending.body}</p>}
          <ul className="permission-paths">
            {pending.targets.map((target) => <li key={target.directoryId}>
              <strong>{target.directoryName}</strong> · <code>{target.branch}</code>
              {pending.kind === "commit"
                ? <> · {target.changedFiles} arquivo(s)<br /><code>{target.files.join(", ")}{target.changedFiles > target.files.length ? ", …" : ""}</code></>
                : <> · {target.commitsAhead} commit(s) → <code>{target.remote}</code></>}
            </li>)}
          </ul>
          <div className="permission-options">
            <button className="primary" disabled={busy || locked} onClick={() => onDecide(pending.id, "approve")}>{busy ? "Aguarde…" : "Aprovar e executar"}</button>
            <button className="secondary" disabled={busy} onClick={() => onDecide(pending.id, "reject")}>Rejeitar</button>
          </div>
        </div>
      ) : draft === "commit" || draft === "all" ? <CommitAssistant key={task.id} branch={task.branch ?? ""} disabled={cannotCommit || (draft === "all" && !prTitle.trim())} scope={suggestionClient ? { client: suggestionClient, projectId: task.projectId, directoryId: task.targetDirectoryId ?? undefined } : undefined}
        onSuggest={onSuggest ? (_, choice) => onSuggest(choice) : undefined}
        submitLabel={draft === "all" ? "Commit, enviar e abrir PR" : "Fazer commit"}
        onCancel={() => setDraft(null)} onReview={(input) => {
          if (draft === "all" && onDeliver) onDeliver({ commit: { title: input.title, body: input.body, filesByDirectory: selection }, pullRequest: { title: prTitle.trim(), ...(prBody.trim() ? { body: prBody.trim() } : {}) } });
          else onRequest({ ...input, ...(direct ? { files: selected.map(({ path }) => path) } : { filesByDirectory: selection }) });
          setDraft(null);
        }}>{draft === "all" ? deliverFields : onDeliver && <button type="button" className="secondary" disabled={busy || locked} onClick={() => setDraft("all")}>Preparar envio e pull request</button>}</CommitAssistant>
      : draft ? (
        <form className="task-publishing-form" onSubmit={submit}>
          <strong>{kindLabel[draft]}</strong>
          {draft === "push" ? <p>A branch <code>{task.branch}</code> será enviada para o remoto <code>{pushRemote ?? "origin não configurado"}</code>.{direct ? " Só o commit criado nesta tarefa é enviado." : ""}</p> : <>
            <label>Título do pull request<input name="title" required maxLength={200} /></label>
            <label>Descrição (opcional)<textarea name="body" rows={3} /></label>
          </>}
          <div className="permission-options">
            <button className="primary" disabled={busy || locked}>{draft === "push" ? "Enviar agora" : "Abrir pull request"}</button>
            <button type="button" className="secondary" onClick={() => setDraft(null)}>Cancelar</button>
          </div>
        </form>
      ) : (
        <div className="permission-options">
          {latest?.kind === "commit" && latest.status === "completed" && latest.id !== dismissedPush && <div ref={pushOffer} tabIndex={-1} role="group" aria-label="Próximo passo após commit">
            <p>Commit concluído. Quer enviar a branch? Você confere o destino antes.</p>
            <button className="secondary" disabled={busy || locked} onClick={() => setDraft("push")}>Enviar a branch…</button>
            <button className="text-button" disabled={busy} onClick={() => setDismissedPush(latest.id)}>Agora não</button>
          </div>}
          {!direct && onDeliver && <button className="primary" disabled={cannotCommit} onClick={() => setDraft("all")}>Commit, enviar e abrir PR</button>}
          {(Object.keys(kindLabel) as OutboundActionKind[]).filter((kind) => !direct || kind !== "pull_request").map((kind) =>
            <button key={kind} className="secondary" disabled={busy || locked || (kind === "commit" && cannotCommit) || (kind === "push" && pushDisabled)} onClick={() => setDraft(kind)}>{kindLabel[kind]}</button>)}
          {!direct && <button className="text-button" disabled={busy || locked} onClick={onRemoveWorktree}>Remover cópia separada</button>}
        </div>
      )}
      {locked && <p className="task-publishing-note">Disponível quando o agente terminar a rodada.</p>}
      {direct && <p className="task-publishing-note publishing-warning">Na própria pasta: o commit entra na branch atual da pasta, sem pull request pelo Eleazar.</p>}
      {latest && (
        <div className={latest.status === "failed" ? "task-failure" : "task-agent-log"}>
          <strong>{kindLabel[latest.kind]}</strong>
          <span>{statusLabel[latest.status]}</span>
          {latest.result && <p>{latest.result}</p>}
        </div>
      )}
    </article>
  );
}
