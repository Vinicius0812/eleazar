import { useEffect, useState } from "react";

import type {
  ControlRoomClient, CoordinationAreaReview, CoordinationDecisionKind, CoordinationParticipant, CoordinationReview, CoordinationSeverity, DecideCoordinationInput
} from "../services/contracts.js";

const names: Record<CoordinationParticipant["provider"], string> = { claude: "Claude", codex: "Codex", antigravity: "Antigravity" };
export const providerLabel = (provider: string) => (names as Record<string, string>)[provider] ?? provider;
export const participantLabel = ({ provider, model }: CoordinationParticipant) => `${names[provider]} · ${model}`;
export const statusLabel: Record<CoordinationReview["status"], string> = {
  pending: "Aguardando a escrita", running: "Revisando", done: "Parecer recebido", blocked: "Bloqueada", failed: "Falhou", cancelled: "Cancelada", interrupted: "Interrompida"
};
const severityLabel: Record<CoordinationSeverity, string> = { blocker: "Bloqueio", major: "Alta", minor: "Baixa", note: "Observação" };
export const verdictLabel = { approved: "Sem impedimentos", changes_requested: "Pede alterações" };
export const decisionLabel: Record<CoordinationDecisionKind, string> = { accepted: "Diff aceito", changes_requested: "Alterações solicitadas", rejected: "Diff recusado" };
const testLabel = { sufficient: "suficiente", insufficient: "insuficiente", unverified: "não verificada" };
const fileLabel = { created: "Criado", modified: "Alterado", deleted: "Removido" };
const version = (hash: string | null) => hash ? hash.slice(0, 12) : "inexistente";
const isStale = (review: Pick<CoordinationReview, "state">) => review.state !== "current";

function StateNote({ review }: { review: Pick<CoordinationReview, "state"> }) {
  return isStale(review)
    ? <p role="alert"><strong>Parecer obsoleto.</strong> Os arquivos não têm mais o conteúdo revisado, ou a Área não pôde ser conferida.</p>
    : <p role="status">Parecer vigente: os arquivos têm o conteúdo revisado.</p>;
}

function DecisionNote({ review }: { review: Pick<CoordinationReview, "state" | "decisions"> }) {
  const last = review.decisions.at(-1);
  if (!last) return null;
  return <p>Decisão registrada: <strong>{decisionLabel[last.decision]}</strong> em <time dateTime={last.at}>{new Date(last.at).toLocaleString("pt-BR")}</time>
    {isStale(review) && ". Ela vale somente para o diff anterior"}.{last.note && ` ${last.note}`}</p>;
}

function DecisionForm({ review, busy, onDecide }: { review: CoordinationReview; busy: boolean; onDecide(decision: CoordinationDecisionKind, note: string): void }) {
  const [note, setNote] = useState("");
  return <div className="coordination-decision">
    <label>Observação da decisão (opcional)<textarea rows={2} maxLength={2000} value={note} disabled={busy} onChange={(event) => setNote(event.target.value)} /></label>
    <div className="chat-card-actions">
      <small>A decisão fica ligada ao diff {review.diffHash?.slice(0, 12)}. Nada é publicado.</small>
      <button type="button" className="secondary" disabled={busy} onClick={() => onDecide("rejected", note)}>Recusar diff</button>
      <button type="button" className="secondary" disabled={busy} onClick={() => onDecide("changes_requested", note)}>Solicitar alterações</button>
      <button type="button" className="primary" disabled={busy} onClick={() => onDecide("accepted", note)}>Aceitar diff</button>
    </div>
  </div>;
}

/** One review with authorship, findings, evidence, versions and the operator's decision. */
export function ReviewCard({ title, executor, review, busy, onDecide, onCancel }: {
  title: string;
  executor: CoordinationParticipant;
  review: CoordinationReview;
  busy: boolean;
  /** Absent while the coordination runs. */
  onDecide?: ((input: Omit<DecideCoordinationInput, "runId" | "subtaskId">) => void) | undefined;
  onCancel?: (() => void) | undefined;
}) {
  const { opinion, diffHash } = review;
  return <article className="coordination-review" aria-label={`Parecer de ${title}`}>
    <h4>{title}: {statusLabel[review.status]}</h4>
    <p>Executor: {participantLabel(executor)}. Revisor: {participantLabel(review.reviewer)}.</p>
    {review.error && <p role="alert">{review.error}</p>}
    {opinion && <>
      <StateNote review={review} />
      <p><strong>{verdictLabel[opinion.verdict]}.</strong> {opinion.summary}</p>
      <h5>Achados</h5>
      {opinion.findings.length ? <ul>{opinion.findings.map((item, index) => <li key={index}><strong>{severityLabel[item.severity]}:</strong> {item.message}{" "}
        <small>{item.path ? <code>{item.path}{item.line ? `:${item.line}` : ""}</code> : "sem arquivo do diff"}</small></li>)}</ul> : <p>O revisor não apontou problemas.</p>}
      <h5>Divergências entre a subtarefa e o diff</h5>
      {opinion.divergences.length ? <ul>{opinion.divergences.map((item, index) => <li key={index}><strong>{item.topic}</strong>
        <ul><li>Pedido: {item.expected}</li><li>No diff: {item.found}</li></ul></li>)}</ul>
        : <p>Nenhuma apontada.</p>}
      <h5>Evidência de testes: {testLabel[opinion.tests.status]}</h5>
      {opinion.tests.note && <p>{opinion.tests.note}</p>}
    </>}
    {diffHash && (review.tests.source === "reported"
      ? <p className="task-request-text">Relato do executor, não verificado pelo Eleazar: {review.tests.text}</p> : <p>O executor não relatou testes. Nenhum teste foi executado pelo Eleazar.</p>)}
    {review.excluded.length > 0 && <><h5>Alterados, mas não revisados</h5>
      <ul>{review.excluded.map((item) => <li key={item.path}><code>{item.path}</code>: {item.reason}</li>)}</ul></>}
    {diffHash && <details><summary>Versões e diff enviado ({review.files.length} arquivo(s))</summary>
      <ul>{review.files.map((file) => <li key={file.path}>{fileLabel[file.kind]}: <code>{file.path}</code> <small>{version(file.before)} → {version(file.after)}</small></li>)}</ul>
      <pre className="coordination-patch" tabIndex={0} aria-label={`Diff revisado de ${title}`}>{review.patch}</pre></details>}
    <DecisionNote review={review} />
    {onDecide && diffHash && review.status === "done" && !isStale(review) && <DecisionForm key={review.decisions.length} review={review} busy={busy}
      onDecide={(decision, note) => onDecide({ diffHash, decision, ...(note.trim() ? { note: note.trim() } : {}) })} />}
    {onCancel && review.status === "running" && <button type="button" className="text-button" disabled={busy} aria-label={`Cancelar revisão de ${title}`} onClick={onCancel}>Cancelar revisão</button>}
  </article>;
}

const refreshMs = 5_000;

/** Opinions about an Area in its Git view. The host compares the reviewed versions with the files on every read. */
export function AreaReviews({ client, projectId, areaId }: { client: ControlRoomClient; projectId: string; areaId: string }) {
  const [reviews, setReviews] = useState<CoordinationAreaReview[] | null>([]);
  useEffect(() => {
    if (!client.listAreaReviews) return;
    let alive = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    async function poll() {
      const next = await client.listAreaReviews!(projectId, areaId).catch(() => null);
      if (!alive) return;
      setReviews(next);
      timer = setTimeout(() => void poll(), refreshMs);
    }
    void poll();
    return () => { alive = false; clearTimeout(timer); };
  }, [client, projectId, areaId]);
  if (reviews === null) return <p role="status">Não foi possível consultar os pareceres desta Área.</p>;
  if (!reviews.length) return null;
  return <section className="git-reviews" aria-label="Pareceres desta Área">
    <h2>Pareceres <span className="chip">{reviews.length}</span></h2>
    <p>Cada parecer cobre somente o diff da subtarefa. As alterações locais abaixo podem incluir outras mudanças.</p>
    {reviews.map(({ runId, subtaskId, conversationId, title, review }) => <details key={`${runId}:${subtaskId}`}>
      <summary>{title}: {isStale(review) ? "obsoleto" : "vigente"}{review.opinion && `, ${verdictLabel[review.opinion.verdict].toLowerCase()}`}</summary>
      <StateNote review={review} />
      <p>Revisor: {participantLabel(review.reviewer)}. {review.excluded.length > 0 && `${review.excluded.length} arquivo(s) alterado(s) não foram revisados.`}</p>
      <ul>{review.files.map((file) => <li key={file.path}><code>{file.path}</code> <small>versão {version(file.after)}</small></li>)}</ul>
      <DecisionNote review={review} />
      <a href={`#/chat/${encodeURIComponent(conversationId)}`}>Abrir o parecer na conversa</a>
    </details>)}
  </section>;
}
