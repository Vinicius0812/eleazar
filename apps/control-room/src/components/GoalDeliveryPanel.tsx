import { useEffect, useRef, useState, type FormEvent } from "react";

import type { GoalDeliveryDiff, GoalDeliveryFile, GoalDeliveryPreview, GoalDeliveryReport, GoalDeliveryWorktree } from "../../../../src/core/goal-delivery-types.js";
import type { GoalCriterionState } from "../../../../src/core/goal-types.js";
import type { GoalClient } from "../services/goal-client.js";
import { DiffView } from "./FileExplorerPage.js";
import { attemptLabel, checkText, count, dateTime, goalFailure } from "./goal-labels.js";
import { gitHash } from "./GitPage.js";
import { Modal } from "./Modal.js";
import { formatDuration } from "./UsageHistory.js";

const stateLabel: Record<GoalCriterionState, string> = { met: "Atendido", unmet: "Não atendido", missing: "Sem conferência", stale: "Conferência antiga" };
const kindLabel: Record<GoalDeliveryFile["kind"], string> = { added: "Novo", modified: "Alterado", deleted: "Excluído" };

/** Read only when asked: it runs Git on every worktree of the goal. */
export function GoalDeliveryPanel({ api, goalId, projectId }: { api: GoalClient; goalId: string; projectId: string }) {
  const [report, setReport] = useState<GoalDeliveryReport | null>(null);
  const [readings, setReadings] = useState(0);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [done, setDone] = useState("");
  async function load() {
    setBusy(true);
    try { setReport(await api.delivery(goalId)); setReadings((value) => value + 1); setError(""); }
    catch (reason) { setError(goalFailure(reason)); }
    finally { setBusy(false); }
  }
  return <section className="goal-section" aria-labelledby="goal-delivery">
    <h2 id="goal-delivery">Conferência e entrega</h2>
    <p>Encerrar a meta não faz commit, push nem pull request. Cada operação pede a sua aprovação.</p>
    <div className="orchestration-actions"><button type="button" className={report ? "secondary" : "primary"} disabled={busy} onClick={() => { setDone(""); void load(); }}>{busy ? "Conferindo…" : report ? "Conferir de novo" : "Abrir relatório"}</button></div>
    {error && <p role="alert">{error}{report && " O relatório abaixo pode estar desatualizado."}</p>}
    {done && <p role="status">{done}</p>}
    {report && <>
      {report.blockers.map((text) => <p key={text} className="orchestration-warning">{text}</p>)}
      <Summary report={report} />
      {!report.worktrees.length && <p>Esta meta não escreveu arquivos.</p>}
      {report.worktrees.map((worktree) => <WorktreeDelivery key={`${worktree.directoryId}:${readings}`} api={api} report={report} worktree={worktree} projectId={projectId}
        onDone={(message) => { setDone(message); void load(); }} />)}
    </>}
  </section>;
}

function Summary({ report }: { report: GoalDeliveryReport }) {
  const { progress, criteria, pending, evidence, duration, usage } = report;
  return <>
    <p className="orchestration-meta">Conferido em {dateTime(report.generatedAt)} · {progress.completed} de {progress.total} etapas · {duration.complete ? "" : "ao menos "}{formatDuration(duration.agentMs)} de agente, {formatDuration(duration.runsMs)} em execução ·
      {" "}{usage.tokensComplete ? "" : "ao menos "}{count(usage.tokens)} tokens em {count(usage.attempts)} tentativa(s)</p>
    <h3>Critérios</h3>
    <ul className="goal-list">{criteria.map((item) => <li key={item.criterionId}><strong>{stateLabel[item.state]}:</strong> {item.description}{item.current && `. ${checkText(item.current)}`}{item.hostIssue && `. O host não conferiu: ${item.hostIssue}`}</li>)}</ul>
    {pending.length > 0 && <><h3>Pendências</h3><ul className="goal-list">{pending.map((text, index) => <li key={index}>{text}</li>)}</ul></>}
    <details><summary>Evidências ({evidence.length})</summary><ul className="goal-list">{evidence.map((item) => <li key={item.attemptId}>
      {item.title}, tentativa {item.attempt} do plano {item.planVersion}: {attemptLabel[item.state]} · {item.checks} conferência(s) · {item.tokens === null ? "consumo não informado" : `${count(item.tokens)} tokens`}{item.durationMs !== null && ` · ${formatDuration(item.durationMs)}`}</li>)}</ul></details>
  </>;
}

function WorktreeDelivery({ api, report, worktree, projectId, onDone }: { api: GoalClient; report: GoalDeliveryReport; worktree: GoalDeliveryWorktree; projectId: string; onDone(message: string): void }) {
  const { directoryId, name, branch, path, pending, committed, commits, pullRequest } = worktree;
  const [selected, setSelected] = useState<string[]>([]);
  const [title, setTitle] = useState(worktree.message.title);
  const [body, setBody] = useState(worktree.message.body);
  const [preview, setPreview] = useState<GoalDeliveryPreview | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const commitRef = useRef<HTMLButtonElement>(null);
  const pushRef = useRef<HTMLButtonElement>(null);
  // The button is disabled while the preview is made and loses the focus, so the dialog alone could not give it back.
  useEffect(() => {
    if (!preview) return;
    const opener = preview.kind === "commit" ? commitRef : pushRef;
    return () => { opener.current?.focus(); };
  }, [preview]);
  const allowed = report.ready && !worktree.issue;
  const selectable = pending.filter(({ blocked }) => !blocked).map((file) => file.path);
  async function review(kind: "commit" | "push") {
    setBusy(true);
    setError("");
    const target = { directoryId, expectedRevision: report.revision };
    try { setPreview(await api.previewDelivery(report.goalId, kind === "commit" ? { ...target, kind, files: selected, title, body } : { ...target, kind })); }
    catch (reason) { setError(goalFailure(reason)); }
    finally { setBusy(false); }
  }
  return <article className="orchestration-item" aria-label={`Entrega: ${name}`}>
    <h3>{name}</h3>
    <p>Branch <code>{branch}</code>{worktree.head && <> em <code>{worktree.head.slice(0, 12)}</code></>}, a partir de <code>{worktree.baseCommit.slice(0, 12)}</code></p>
    {worktree.issue && <p className="orchestration-warning">{worktree.issue}</p>}
    {worktree.changedSinceGoal && <p className="orchestration-warning">Os arquivos ou commits diferem do último registro da execução. Um commit feito aqui também causa isso. Confira o diff.</p>}
    <h4>Sem commit ({pending.length})</h4>
    {selectable.length > 1 && <label className="automation-check"><input type="checkbox" checked={selected.length === selectable.length} onChange={(event) => setSelected(event.target.checked ? selectable : [])} /> Selecionar todos os permitidos</label>}
    <FileList api={api} goalId={report.goalId} directoryId={directoryId} files={pending} scope="pending" selected={selected}
      onToggle={(file, on) => setSelected((items) => on ? [...items, file] : items.filter((item) => item !== file))} />
    {committed.length > 0 && <details><summary>Em commits da meta ({commits.length} commit(s), {committed.length} arquivo(s))</summary>
      <ul className="goal-list">{commits.map(({ hash, subject }) => <li key={hash}><code>{hash.slice(0, 12)}</code> {subject}</li>)}</ul>
      <FileList api={api} goalId={report.goalId} directoryId={directoryId} files={committed} scope="committed" /></details>}
    {pending.length > 0 && <>
      <label>Título do commit<input maxLength={300} value={title} onChange={(event) => setTitle(event.target.value)} /></label>
      <label>Descrição do commit<textarea rows={5} maxLength={10_000} value={body} onChange={(event) => setBody(event.target.value)} /></label></>}
    {error && <p role="alert">{error}</p>}
    <div className="orchestration-actions">
      {pending.length > 0 && <button ref={commitRef} type="button" className="primary" disabled={busy || !allowed || !selected.length || !title.trim()} onClick={() => void review("commit")}>Revisar commit ({selected.length})</button>}
      {commits.length > 0 && <button ref={pushRef} type="button" className="secondary" disabled={busy || !allowed} onClick={() => void review("push")}>Revisar push</button>}
      <a className="text-button" href={gitHash(projectId, directoryId)}>Abrir Central Git da pasta original</a>
    </div>
    <details><summary>Preparar pull request</summary>
      <p>O Eleazar não abre nem mescla pull requests de metas. Envie a branch, abra o pull request e escolha a base você mesmo.</p>
      <label>Título do pull request<input readOnly value={pullRequest.title} /></label>
      <label>Descrição do pull request<textarea readOnly rows={8} value={pullRequest.body} /></label>
      {pullRequest.url ? <p><a href={pullRequest.url} target="_blank" rel="noreferrer">Abrir no GitHub</a>, depois do push.</p> : <p>O origin não é um repositório do GitHub reconhecido. Use a página do seu servidor.</p>}
    </details>
    <details><summary>Destino da worktree</summary>
      <p>Ela continua em <code>{path}</code>. Nada a remove, nem ao arquivar a meta.</p>
      <p>Depois do merge, confira se não resta mudança e remova você mesmo, na pasta original, com <code>git worktree remove</code>, sem <code>--force</code>.</p>
    </details>
    {preview && <DeliveryDialog api={api} preview={preview} onClose={() => setPreview(null)} onDone={(message) => { setPreview(null); onDone(message); }} />}
  </article>;
}

function FileList({ api, goalId, directoryId, files, scope, selected, onToggle }: {
  api: GoalClient; goalId: string; directoryId: string; files: readonly GoalDeliveryFile[]; scope: "pending" | "committed"; selected?: readonly string[]; onToggle?(path: string, on: boolean): void;
}) {
  const [open, setOpen] = useState<{ path: string; diff: GoalDeliveryDiff | null; error: string } | null>(null);
  async function show(path: string) {
    if (open?.path === path) { setOpen(null); return; }
    setOpen({ path, diff: null, error: "" });
    const result = await api.deliveryDiff(goalId, { directoryId, path, scope }).then((diff) => ({ path, diff, error: "" }), (reason: unknown) => ({ path, diff: null, error: goalFailure(reason) }));
    setOpen((current) => current?.path === path ? result : current);
  }
  if (!files.length) return <p>Nenhuma alteração.</p>;
  return <ul className="orchestration-steps">{files.map(({ path, kind, additions, deletions, blocked }) => <li key={path}>
    {onToggle && <label className="automation-check"><input type="checkbox" aria-label={`Incluir ${path}`} disabled={blocked !== null} checked={selected?.includes(path) ?? false} onChange={(event) => onToggle(path, event.target.checked)} /> <code>{path}</code></label>}
    {!onToggle && <code>{path}</code>}
    <p className="orchestration-meta">{kindLabel[kind]}{additions !== null && ` · +${additions}`}{deletions !== null && ` −${deletions}`}</p>
    {blocked ? <p className="orchestration-warning">{blocked}</p> : <button type="button" className="text-button" aria-expanded={open?.path === path} aria-label={`Diff de ${path}`} onClick={() => void show(path)}>{open?.path === path ? "Ocultar diff" : "Ver diff"}</button>}
    {open?.path === path && (open.error ? <p role="alert">{open.error}</p> : !open.diff ? <p role="status">Carregando diff…</p> : <DiffView diff={open.diff.diff} truncated={open.diff.truncated} binary={false} path={path} />)}
  </li>)}</ul>;
}

/** The approval of one operation. A preview is used once, so a refusal leads back to another review. */
function DeliveryDialog({ api, preview, onClose, onDone }: { api: GoalClient; preview: GoalDeliveryPreview; onClose(): void; onDone(message: string): void }) {
  const [agreed, setAgreed] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const { id, kind, goalId, branch, head, tree, remote, files, title, body, commits, leftOut, fingerprint, newBranch } = preview;
  const commit = kind === "commit";
  async function submit(event: FormEvent) {
    event.preventDefault();
    setBusy(true);
    try { onDone((await api.confirmDelivery(goalId, { previewId: id, kind, fingerprint, confirm: true })).message); }
    catch (reason) { setError(goalFailure(reason)); setBusy(false); }
  }
  return <Modal title={commit ? "Aprovar commit" : "Aprovar push"} onClose={onClose} busy={busy}>
    <form className="automation-form" onSubmit={(event) => void submit(event)}>
      <p>Branch <code>{branch}</code>. {commit ? "Commit atual" : "Commit enviado"}: <code>{head}</code></p>
      {commit ? <>
        <p>Conteúdo: <code>{tree}</code></p>
        <pre tabIndex={0} aria-label="Mensagem do commit">{[title, body].filter(Boolean).join("\n\n")}</pre>
        <ul className="goal-list">{files.map((path) => <li key={path}><code>{path}</code></li>)}</ul>
      </> : <>
        <p>Destino: <code>{remote}</code>{newBranch && ". A branch será criada."}</p>
        <ul className="goal-list">{commits.map(({ hash, subject }) => <li key={hash}><code>{hash.slice(0, 12)}</code> {subject}</li>)}</ul>
      </>}
      {leftOut > 0 && <p className="orchestration-warning">{leftOut} alteração(ões) sem commit ficam fora.</p>}
      <p className="orchestration-meta">Vale até {dateTime(preview.expiresAt)}, para uma única operação. Qualquer mudança invalida a aprovação.</p>
      <label className="automation-check"><input type="checkbox" checked={agreed} disabled={busy || error !== ""} onChange={(event) => setAgreed(event.target.checked)} /> {commit ? `Revisei e aprovo este commit (${tree?.slice(0, 12)}).` : `Revisei e aprovo o envio de ${head.slice(0, 12)}.`}</label>
      {error && <p role="alert">{error} Confira a branch antes de gerar outra revisão.</p>}
      <div className="form-actions">
        <button type="button" className="secondary" disabled={busy} onClick={onClose}>Voltar</button>
        <button className="primary" disabled={busy || !agreed || error !== ""}>{busy ? "Aguarde…" : commit ? "Criar commit" : "Enviar branch"}</button>
      </div>
    </form>
  </Modal>;
}
