import type { ReactNode } from "react";
import { ArrowLeft, MessageSquare, Terminal } from "lucide-react";

import { PreviousTurns } from "./PreviousTurns.js";
import { ExecutionSession } from "./ExecutionSession.js";
import { TaskChangesSummary } from "./TaskChangesSummary.js";
import { isLiveExecution, type ControlRoomClient, type LogEntry, type Run, type Task } from "../services/contracts.js";

const statusCopy: Record<Task["status"], string> = {
  queued: "A tarefa está na fila. Execute quando quiser começar.",
  planning: "O Eleazar está preparando a rodada. O agente ainda não começou.",
  running: "O agente está trabalhando. Esta página se atualiza sozinha.",
  waiting_approval: "Aprove as pastas da tarefa para que ela volte à fila.",
  completed: "O agente terminou. Revise o resultado ou peça o próximo passo.",
  failed: "Veja por que parou e tente de novo.",
  cancelled: "A tarefa foi cancelada.",
};

export function TaskWorkspace({ client, onSessionChanged, task, statusLabel, projectName, directoryName, scopeNames, run, previousRuns = [], latestLog, failure, actions, followUp, publishing, view = "conversation", back = { href: "#/tasks", label: "Voltar à fila" } }: {
  /** Where "back" leads from the task: its project. */
  back?: { href: string; label: string };
  client: ControlRoomClient;
  onSessionChanged?: () => void;
  task: Task;
  statusLabel: string;
  projectName: string;
  directoryName: string;
  scopeNames: string;
  run: Run | undefined;
  /** Earlier turns of the task, oldest first. */
  previousRuns?: Run[];
  latestLog: LogEntry | undefined;
  failure: string | undefined;
  actions: ReactNode;
  /** Composer for another turn, shown once the last one finished. */
  followUp?: ReactNode;
  /** Commit, push and pull request panel, only for tasks that own a branch. */
  publishing?: ReactNode;
  /** Which tab is open: the conversation with the agent, or what leaves the worktree. */
  view?: "conversation" | "publish";
}) {
  if (view === "publish") {
    return publishing ? <>{publishing}</> : (
      <div className="empty task-publish-empty">
        <strong>Nada para entregar por aqui</strong>
        <p>Esta tarefa trabalha na própria pasta do projeto, sem branch própria. Commit, envio e pull request ficam disponíveis para tarefas em cópia separada.</p>
      </div>
    );
  }
  const awaitsAcpDecision = task.status === "waiting_approval" && run !== undefined && isLiveExecution(task, run);
  const showSession = Boolean(run) && (awaitsAcpDecision || (task.status !== "queued" && task.status !== "waiting_approval"));
  const showLog = (task.status === "planning" || task.status === "running" || task.status === "failed");
  const showProvider = showLog || showSession;

  return (
    <>
      <article className="task-turn task-request" aria-labelledby="task-request-title">
        <div className="task-turn-heading">
          <MessageSquare size={16} aria-hidden="true" />
          <h2 id="task-request-title">Sua solicitação</h2>
          <time dateTime={task.createdAt}>{new Date(task.createdAt).toLocaleString("pt-BR")}</time>
        </div>
        <p className="task-request-text">{task.prompt}</p>
        {run?.prompt && !showSession && <div className="task-follow-up-message"><strong>Última mensagem enviada</strong><p className="task-request-text">{run.prompt}</p></div>}
        <details className="task-context">
          <summary>Contexto da tarefa</summary>
          <dl>
            <div><dt>Projeto</dt><dd>{projectName}</dd></div>
            <div><dt>Pasta principal</dt><dd>{directoryName}</dd></div>
            {task.directoryIds.length > 1 && <div><dt>Pastas</dt><dd>{scopeNames}</dd></div>}
            <div><dt>Onde trabalha</dt><dd>{task.branch ? <>Cópia separada na branch <code>{task.branch}</code></> : "Na própria pasta, sem branch própria"}</dd></div>
            {task.branch && task.worktreePath && <div><dt>Cópia separada</dt><dd><code>{task.worktreePath}</code></dd></div>}
          </dl>
        </details>
      </article>
      {previousRuns.length > 0 && <PreviousTurns client={client} runs={previousRuns} />}
      <article className="task-turn task-agent" aria-labelledby="task-agent-title">
        <div className="task-turn-heading">
          <Terminal size={17} aria-hidden="true" />
          <h2 id="task-agent-title">Andamento</h2>
          {showProvider && run?.provider && <span className="provider-tag">{run.provider}</span>}
        </div>
        <div className="task-progress" role="status" aria-label="Status da tarefa" aria-atomic="true">
          <span className={`status ${task.status}`}>{task.waitingForSlot ? "Na fila de execução" : statusLabel}</span>
          <p>{awaitsAcpDecision ? "O agente espera a sua decisão sobre uma permissão." : task.waitingForSlot ? "A rodada começa automaticamente quando houver vaga." : statusCopy[task.status]}</p>
        </div>
        {failure && <div className="task-failure"><strong>Por que parou</strong><p>{failure}</p></div>}
        {showLog && latestLog && (
          <div className="task-agent-log">
            <strong>Último registro</strong>
            <time dateTime={latestLog.createdAt}>{new Date(latestLog.createdAt).toLocaleTimeString("pt-BR")}</time>
            <p>{latestLog.message}</p>
          </div>
        )}
        {showSession && run && <ExecutionSession key={run.id} client={client} executionId={run.id} showRequest={Boolean(run.prompt)} showOutcome={!failure} {...(onSessionChanged ? { onChanged: onSessionChanged } : {})} />}
        {task.status !== "queued" && <TaskChangesSummary client={client} task={task} />}
        {followUp}
        <div className="task-next-actions">
          <a className="text-button" href={back.href}><ArrowLeft size={15} aria-hidden="true" /> {back.label}</a>
          {actions}
        </div>
      </article>
    </>
  );
}
