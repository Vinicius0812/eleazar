import { MessageSquare, Send } from "lucide-react";
import type { ReactNode } from "react";
import { readableSummary } from "../services/run-messages.js";
import type { ControlRoomClient, Run, Task, TaskOutboundAction, TaskPullRequest } from "../services/contracts.js";
import { TaskChangesSummary } from "./TaskChangesSummary.js";
import { taskTabHash } from "./TaskTabs.js";

function deliveryStatus(actions: readonly TaskOutboundAction[], pullRequests: readonly TaskPullRequest[]) {
  const remoteAction = actions.find((action) => action.kind !== "commit");
  if (remoteAction?.status === "pending") return "Há um envio aguardando sua aprovação.";
  if (remoteAction?.status === "running") return "O envio está em andamento. Aguarde o resultado.";
  if (remoteAction?.status === "failed") return "O último envio não terminou com sucesso. Confira os detalhes da entrega.";
  if (pullRequests.some((request) => request.state === "open")) return "Há uma proposta de alteração aberta no GitHub.";
  if (pullRequests.some((request) => request.state === "merged")) return "Há alterações integradas no GitHub.";
  if (actions.some((action) => action.kind !== "commit" && action.status === "completed")) return "Há um envio registrado pelo Eleazar.";
  if (actions.some((action) => action.kind === "commit" && action.status === "completed")) return "Há um registro local das alterações (commit).";
  return "Nenhum envio registrado pelo Eleazar para esta tarefa.";
}

export function TaskResult({ client, task, run, actions, pullRequests, canPrepareDelivery, technicalDetails }: {
  client: ControlRoomClient;
  task: Task;
  run: Run | undefined;
  actions: readonly TaskOutboundAction[];
  pullRequests: readonly TaskPullRequest[];
  canPrepareDelivery: boolean;
  technicalDetails: ReactNode;
}) {
  const summary = readableSummary(run?.summary);
  return (
    <section className="task-result" aria-labelledby="task-result-title">
      <header className="task-result-heading">
        <span className="status completed">Pronta para conferir</span>
        <h2 id="task-result-title">Resultado da tarefa</h2>
      </header>
      <div className="task-result-facts">
        <section aria-labelledby="task-result-changes">
          <h3 id="task-result-changes">O que mudou</h3>
          <p className="task-request-text">{summary ? <>Resumo do agente: {summary}</> : "O agente não registrou um resumo para esta tarefa."}</p>
        </section>
        <section aria-labelledby="task-result-verification">
          <h3 id="task-result-verification">O que foi verificado</h3>
          <p>O Eleazar não tem resultado de testes confirmado para esta rodada. Consulte a conversa para ver o que o agente relatou.</p>
        </section>
        <section aria-labelledby="task-result-delivery">
          <h3 id="task-result-delivery">Situação da entrega</h3>
          <p>{deliveryStatus(actions, pullRequests)} O Eleazar não confirma se algo já foi publicado ou está no ar.</p>
        </section>
      </div>
      <TaskChangesSummary client={client} task={task} review />
      <div className="task-result-actions">
        <a className="secondary" href={taskTabHash(task.id, "conversation")}><MessageSquare size={15} aria-hidden="true" /> Pedir ajuste</a>
        {canPrepareDelivery && <a className="secondary" href={taskTabHash(task.id, "publish")}><Send size={15} aria-hidden="true" /> Preparar entrega</a>}
      </div>
      <details className="task-context">
        <summary>Detalhes técnicos</summary>
        {run && <a className="text-button" href={`#/executions/${encodeURIComponent(run.id)}`}>Ver rodada e histórico</a>}
        {technicalDetails}
      </details>
    </section>
  );
}
