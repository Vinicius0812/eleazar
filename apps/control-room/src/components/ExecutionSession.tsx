import { Ban, MessageSquare, ShieldQuestion, Terminal } from "lucide-react";

import { AutonomySummary, recordedPolicy } from "./AutonomySummary.js";
import { AgentConversation } from "./AgentConversation.js";
import { AutomaticEditHistory } from "./AutomaticEditHistory.js";
import { AgentMarkdown } from "./AgentMarkdown.js";
import { LoadingOverlay } from "./LoadingOverlay.js";
import { FallbackTrail, fallbackOf } from "./RoutingFallbacks.js";
import { usageSummary } from "./UsageHistory.js";
import { useExecutionSession, type ConnectionState } from "./useExecutionSession.js";
import { type ControlRoomClient, type ExecutionDetail, type ExecutionEvent, type ExecutionPermission } from "../services/contracts.js";
import { readableSummary } from "../services/run-messages.js";

const connectionCopy: Record<ConnectionState, string> = {
  loading: "Carregando sessão…",
  connecting: "Conectando ao agente…",
  live: "Ao vivo",
  reconnecting: "Reconectando…",
  closed: "Sessão encerrada",
  error: "Conexão perdida"
};
const permissionStatusCopy: Record<ExecutionPermission["status"], string> = { pending: "Aguardando decisão", selected: "Decidida", cancelled: "Cancelada" };

/**
 * Per-execution ACP session shared by the task workspace and the execution result page:
 * the request, the agent's conversation as it happens, permission decisions and cancel.
 * Legacy executions (no events) fall back to the persisted output/summary.
 */
export function ExecutionSession({ client, executionId, showRequest = true, showOutcome = true, onChanged, retryDelayMs }: {
  client: ControlRoomClient;
  executionId: string;
  showRequest?: boolean;
  /** False when the host screen already shows the failure reason from the snapshot, to avoid repeating it. */
  showOutcome?: boolean;
  onChanged?: () => void;
  retryDelayMs?: (attempt: number) => number;
}) {
  const session = useExecutionSession(client, executionId, onChanged, retryDelayMs);
  const { detail, permissions, connection, error, actionError, pendingAction } = session;
  const { items, plan, started, settled, active: hasEvents, autoDecisions } = session.view;
  if (!detail && connection !== "error") return <div className="loading-area"><LoadingOverlay label="Carregando sessão…" /></div>;
  if (!detail) {
    return <div className="error" role="alert">
      {error || "Não foi possível carregar a sessão."} <button className="text-button" onClick={session.retry}>Tentar novamente</button>
    </div>;
  }
  const { execution, task } = detail;
  const usage = usageSummary(execution.usage);
  const outcome = failedOutcome(execution, session.view.failure);
  const active = (execution.status === "running" || execution.status === "planned") && !settled;
  const pending = permissions.filter((permission) => permission.status === "pending");
  const decided = permissions.filter((permission) => permission.status !== "pending");
  const preparing = active && execution.status === "planned" && !started;
  const queued = preparing && task.waitingForSlot;
  const editPolicy = session.view.editPolicy?.payload;
  const autonomy = recordedPolicy(editPolicy?.autonomy);
  const settings = session.view.executionSettings?.payload;
  // Persisted fallback for runs without streamed text (legacy history or a reload). For a failed or
  // cancelled run it is kept as partial output, unless it merely repeats the reason shown above.
  const persisted = execution.output?.trim() || "";
  const persistedBody = outcome
    ? (persisted && !repeatsReason(persisted, outcome.message) ? persisted : "")
    : persisted || execution.summary?.trim() || "";
  const body = !active && !items.some((item) => item.kind === "message") ? persistedBody : "";
  const waiting = !active ? null : queued ? "Aguardando uma vaga para executar." : preparing
    ? task.usesWorktree ? "Criando a cópia separada da tarefa. Em repositórios grandes isso pode levar alguns minutos." : "Preparando a rodada…"
    : pending.length ? "O agente aguarda a sua decisão para continuar."
    : hasEvents ? "O agente está trabalhando…" : "Aguardando a primeira resposta do agente…";

  return (
    <section className="execution-session" aria-label="Sessão do agente">
      {showRequest && (
        <article className="session-request">
          <div className="task-turn-heading"><MessageSquare size={16} aria-hidden="true" /><h3>{execution.prompt ? "Mensagem desta continuação" : "Mensagem original"}</h3></div>
          <p className="task-request-text">{execution.prompt ?? task.prompt}</p>
        </article>
      )}
      <div className="session-status" role="status" aria-live="polite">
        <span className={`connection-pill ${connection}`}>{queued ? "Na fila" : preparing && (connection === "connecting" || connection === "live") ? "Preparando…" : connectionCopy[connection]}</span>
        {execution.model && <span className="provider-tag">{execution.model}</span>}
        {settings?.mode === "restricted" && <span className="provider-tag">Modo restrito</span>}
        {settings?.lean === true && <span className="provider-tag">Contexto reduzido pedido</span>}
        {typeof settings?.thoughtLevel === "string" && <span className="provider-tag">Raciocínio: {settings.thoughtLevel}</span>}
        {execution.transport === "legacy" && <span className="provider-tag">Legado</span>}
        {active && (
          <button className="secondary session-cancel" disabled={pendingAction} onClick={() => void session.cancel()}>
            <Ban size={15} aria-hidden="true" /> {pendingAction ? "Aguarde…" : "Cancelar rodada"}
          </button>
        )}
      </div>
      <FallbackTrail fallbacks={session.view.fallbacks.flatMap(({ payload }) => fallbackOf(payload) ?? [])} />
      {usage && <p>Consumo informado: {usage}.</p>}
      {autonomy && <AutonomySummary policy={autonomy} review={editPolicy?.mode === "review"} />}
      {editPolicy && <details className="edit-policy-summary">
        <summary>{autonomy ? editPolicy.mode === "review" ? "Revisão adicional nesta rodada" : "Regras do perfil nesta rodada"
          : "Aprovar edições: " + (editPolicy.mode === "scope" ? "Automático" : "Uma a uma") + " · só nesta rodada"}</summary>
        <p>{autonomy ? "Pastas da rodada sujeitas ao perfil" : "A próxima rodada volta ao padrão. Pastas em que o agente pode editar:"}</p>
        <ul>{(Array.isArray(editPolicy.roots) ? editPolicy.roots : []).filter((root): root is string => typeof root === "string").map((root) => <li key={root}><code>{root}</code></li>)}</ul>
      </details>}
      {outcome && showOutcome && (
        <div className="task-failure" role="alert">
          <strong>{outcomeTitle[outcome.kind]}</strong>
          <p>{outcome.message ?? outcomeFallback[outcome.kind]}</p>
        </div>
      )}
      {error && connection !== "closed" && <div className="error" role="alert">Falha na conexão com o fluxo de eventos: {error} {connection === "error" && <button className="text-button" onClick={session.retry}>Tentar novamente</button>}</div>}
      {actionError && <div className="error" role="alert">{actionError}</div>}
      <AgentConversation provider={execution.provider} items={items} plan={plan} active={active} waiting={waiting}>
        {body && <AgentMarkdown>{body}</AgentMarkdown>}
      </AgentConversation>
      {pending.map((permission) => <PermissionCard key={permission.id} permission={permission} busy={pendingAction} onChoose={(optionId) => void session.respond(permission.id, optionId)} />)}
      <AutomaticEditHistory events={autoDecisions} />
      {decided.length > 0 && (
        <div className="session-tools">
          <div className="task-turn-heading"><Terminal size={16} aria-hidden="true" /><h3>Decisões de permissão</h3></div>
          <ul>
            {decided.map((permission) => <li key={permission.id}>
              <strong>{permission.title}</strong>
              <span className="tool-status">{permission.status === "selected" ? permission.options.find((option) => option.id === permission.selectedOptionId)?.name ?? permissionStatusCopy.selected : permissionStatusCopy[permission.status]}</span>
            </li>)}
          </ul>
        </div>
      )}
    </section>
  );
}

/** True only when the normalized output is exactly the reason; a truncated reason never hides a fuller output. */
function repeatsReason(output: string, reason: string | null): boolean {
  return reason !== null && (readableSummary(output) ?? output) === reason;
}

type OutcomeKind = "failed" | "cancelled" | "interrupted";
const outcomeTitle: Record<OutcomeKind, string> = { failed: "Por que parou", cancelled: "Motivo do cancelamento", interrupted: "Rodada interrompida" };
const outcomeFallback: Record<OutcomeKind, string> = {
  failed: "A rodada parou com erro e nenhum detalhe foi registrado.",
  cancelled: "A rodada foi cancelada e nenhum motivo foi registrado.",
  interrupted: "A rodada foi interrompida e nenhum motivo foi registrado."
};

/**
 * Why a run ended unsuccessfully. A terminal event can arrive before the detail snapshot is
 * refreshed, so it counts as much as `execution.status`; the persisted summary wins as the fuller text.
 * Returns null for running and completed runs.
 */
function failedOutcome(execution: ExecutionDetail["execution"], event: ExecutionEvent | null): { kind: OutcomeKind; message: string | null } | null {
  const kind: OutcomeKind | null = event ? event.kind as OutcomeKind : execution.status === "failed" || execution.status === "cancelled" ? execution.status : null;
  if (!kind) return null;
  const payload = event?.payload;
  const fromEvent = typeof payload?.summary === "string" ? payload.summary : typeof payload?.reason === "string" ? payload.reason : null;
  return { kind, message: readableSummary(execution.summary) ?? readableSummary(fromEvent) };
}

/** One pending agent permission with its options; shared by the run, the inbox and the chat cards. */
export function PermissionCard({ permission, busy, onChoose }: { permission: ExecutionPermission; busy: boolean; onChoose(optionId: string): void }) {
  return (
    <div className="permission-card" role="group" aria-label={`Permissão: ${permission.title}`}>
      <span className="approval-label"><ShieldQuestion size={14} aria-hidden="true" /> O AGENTE PRECISA DE UMA DECISÃO</span>
      <h4>{permission.title}</h4>
      <p>{permission.toolName ?? permission.toolKind ?? "Ferramenta"} solicita permissão para continuar.</p>
      {permission.locations.length > 0 && <ul className="permission-paths">{permission.locations.map((path) => <li key={path}><code>{path}</code></li>)}</ul>}
      {permission.requiresElevation && <p className="permission-warning">Esta ação sai das pastas da tarefa e não pode ser aprovada aqui. Recuse ou cancele a rodada.</p>}
      <div className="permission-options">
        {permission.options.map((option) => {
          const blocked = option.kind === "allow_always" || (option.kind === "allow_once" && permission.requiresElevation);
          return <button key={option.id} className={option.kind.startsWith("allow") ? "primary" : "secondary"} disabled={busy || blocked}
            title={blocked ? "Indisponível: o Eleazar não concede permissões permanentes nem fora das pastas da tarefa." : undefined}
            onClick={() => onChoose(option.id)}>{option.name}</button>;
        })}
      </div>
    </div>
  );
}
