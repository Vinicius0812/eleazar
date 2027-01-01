import { AlertTriangle, ArrowRight, Check, GitPullRequest, Send, ShieldCheck, ShieldQuestion, Target, X } from "lucide-react";

import type { GoalAttention } from "../../../../src/core/goal-delivery-types.js";
import { relativeTime } from "../services/board.js";
import type { InboxItem, InboxReason } from "../services/inbox.js";
import { PermissionCard } from "./ExecutionSession.js";
import type { WaitingPermissions } from "./PendingPermissions.js";

const reasonCopy: Record<InboxReason, { label: string; icon: typeof Send }> = {
  permission: { label: "Permissão do agente", icon: ShieldQuestion },
  publication: { label: "Entregar", icon: Send },
  scope: { label: "Pastas da tarefa", icon: ShieldCheck },
  failure: { label: "Parou com erro", icon: AlertTriangle },
  pull_request: { label: "Pull request", icon: GitPullRequest },
};

const goalReason: Record<GoalAttention["reason"], string> = {
  plan: "Plano de meta", approval: "Permissão da meta", decision: "Critérios da meta", stopped: "Meta parada", delivery: "Entrega da meta"
};

/**
 * One list of every decision waiting on the operator. Agent permissions and the folders of a
 * task can be decided right here; the rest links to where the decision is taken.
 */
export function NeedsYouInbox({ items, goals = [], projectName, limit, permissions = [], busy = false, onPermission, onScope }: {
  items: InboxItem[];
  /** Goals are always decided on their own page, where the content is. */
  goals?: readonly GoalAttention[];
  projectName(projectId: string): string;
  /** Shows only the first items, as on the overview. */
  limit?: number;
  /** Pending agent permissions of the live runs, answered inline when `onPermission` is given. */
  permissions?: WaitingPermissions[];
  busy?: boolean;
  onPermission?(executionId: string, permissionId: string, optionId: string): void;
  /** Approves the folders of a task that uses more than one (back to the queue) or cancels it. */
  onScope?(taskId: string, decision: "approve" | "reject"): void;
}) {
  const visible = limit === undefined ? items : items.slice(0, limit);
  const visibleGoals = limit === undefined ? goals : goals.slice(0, Math.max(0, limit - visible.length));
  if (!items.length && !goals.length) {
    return (
      <div className="empty success-empty">
        <Check size={24} aria-hidden="true" />
        <strong>Nada depende de você agora</strong>
        <span>Permissões, entregas, pastas para aprovar e erros aparecem aqui assim que surgirem.</span>
      </div>
    );
  }
  return (
    <ul className="inbox-list" aria-label="Itens que precisam de você">
      {visible.map((item) => {
        const reason = reasonCopy[item.reason];
        const waiting = item.reason === "permission" ? permissions.find((entry) => entry.task.id === item.task.id) : undefined;
        return (
          <li key={`${item.task.id}-${item.reason}`} className={`inbox-item reason-${item.reason}`}>
            <span className="inbox-reason"><reason.icon size={14} aria-hidden="true" /> {reason.label}</span>
            <span className="inbox-copy">
              <strong>{item.task.title}</strong>
              <small>{projectName(item.task.projectId)} · {item.fact}</small>
            </span>
            <time dateTime={item.at} title={new Date(item.at).toLocaleString("pt-BR")}>{relativeTime(item.at)}</time>
            <a className="text-button" href={item.href} aria-label={`${item.action}: ${item.task.title}`}>{item.action} <ArrowRight size={14} aria-hidden="true" /></a>
            {waiting && onPermission && limit === undefined && (
              <div className="inbox-decision">
                {waiting.permissions.map((permission) => (
                  <PermissionCard key={permission.id} permission={permission} busy={busy} onChoose={(optionId) => onPermission(waiting.run.id, permission.id, optionId)} />
                ))}
              </div>
            )}
            {item.reason === "scope" && onScope && limit === undefined && (
              <div className="inbox-decision inbox-scope" role="group" aria-label={`Pastas de ${item.task.title}`}>
                <p>A tarefa usa mais de uma pasta. Aprovar libera o agente para trabalhar em todas; recusar cancela a tarefa.</p>
                <button type="button" className="secondary danger" disabled={busy} onClick={() => onScope(item.task.id, "reject")}><X size={15} aria-hidden="true" /> Recusar</button>
                <button type="button" className="primary" disabled={busy} onClick={() => onScope(item.task.id, "approve")}><Check size={15} aria-hidden="true" /> Aprovar pastas</button>
              </div>
            )}
          </li>
        );
      })}
      {visibleGoals.map(({ goalId, projectId, title, reason, fact, at }) => (
        <li key={`goal-${goalId}`} className="inbox-item">
          <span className="inbox-reason"><Target size={14} aria-hidden="true" /> {goalReason[reason]}</span>
          <span className="inbox-copy"><strong>{title}</strong><small>{projectName(projectId)} · {fact}</small></span>
          <time dateTime={at} title={new Date(at).toLocaleString("pt-BR")}>{relativeTime(at)}</time>
          <a className="text-button" href={`#/goals/${encodeURIComponent(goalId)}`} aria-label={`Abrir meta: ${title}`}>Abrir meta <ArrowRight size={14} aria-hidden="true" /></a>
        </li>
      ))}
    </ul>
  );
}
