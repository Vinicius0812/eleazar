import type { GoalActionDecision } from "../../../../src/core/goal-isolation-types.js";
import type { GoalAction } from "../../../../src/core/goal-permissions.js";
import type { GoalStepStatus } from "../../../../src/core/goal-plan-types.js";
import type { GoalAttemptState, GoalNextAction, GoalSendState } from "../../../../src/core/goal-run-types.js";
import type { GoalCriterion, GoalCriterionCheck, GoalLimitReached, GoalStatus } from "../../../../src/core/goal-types.js";
import type { GoalStreamEvent } from "../services/goal-client.js";
import { hostReadError } from "./UsageHistory.js";

export const goalStatusLabel: Record<GoalStatus, string> = {
  draft: "Rascunho", planning: "Em planejamento", waiting_approval: "Aguardando aprovação", ready: "Aprovada", running: "Em execução", paused: "Pausada",
  blocked: "Bloqueada", completed: "Concluída", failed: "Falhou", cancelled: "Cancelada", expired: "Vencida"
};
export const stepStatusLabel: Record<GoalStepStatus, string> = { pending: "Pendente", running: "Em andamento", completed: "Concluída", failed: "Falhou", blocked: "Bloqueada", cancelled: "Cancelada" };
export const attemptLabel: Record<GoalAttemptState, string> = {
  sending: "Em envio", verifying: "Em verificação", completed: "Concluída", failed: "Falhou", interrupted: "Interrompida", not_sent: "Não enviada"
};
export const sendLabel: Record<GoalSendState, string> = { not_started: "não enviado", dispatching: "em entrega", confirmed: "entregue ao agente", uncertain: "incerto" };
export const limitLabel: Record<GoalLimitReached, string> = { deadline: "o prazo", tokens: "o limite de tokens", attempts: "o limite de tentativas", no_progress: "o limite de etapas sem progresso" };
export const priorityLabel = { low: "Baixa", normal: "Normal", high: "Alta", critical: "Crítica" };
export const criterionKindLabel: Record<GoalCriterion["kind"], string> = { command: "Comando", file: "Arquivo", operator_review: "Conferência sua" };
export const permissionLabel = { allow: "Permitir", ask: "Perguntar", deny: "Negar" };
export const actionLabel: Record<GoalAction, string> = {
  read: "Ler arquivos", create: "Criar arquivos", edit: "Editar arquivos", delete: "Excluir arquivos", tests: "Rodar testes", dependencies: "Instalar dependências",
  sensitive_files: "Arquivos sensíveis", commit: "Commit", push: "Push", merge: "Merge", deploy: "Deploy"
};
export const auditLabel: Record<GoalActionDecision, string> = { authorized: "Autorizada", refused: "Recusada", applied: "Aplicada", unexpected: "Inesperada" };
export const eventLabel: Record<GoalStreamEvent["kind"], string> = {
  run_started: "Execução iniciada", step_sending: "Etapa em envio", step_answered: "Resposta recebida", step_completed: "Etapa concluída", step_failed: "Etapa falhou",
  step_interrupted: "Etapa interrompida", step_not_sent: "Etapa não enviada", verification_pending: "Verificação pendente", review_recorded: "Decisão registrada",
  approval_requested: "Aprovação pedida", approval_closed: "Aprovação encerrada", run_ended: "Execução encerrada"
};
export const momentLabel = (moment: string) => moment === "step_dispatching" ? "Entrega em andamento" : moment === "step_confirmed" ? "Entrega confirmada" : (eventLabel as Record<string, string>)[moment] ?? moment;

export const count = (value: number) => value.toLocaleString("pt-BR");
export const dateTime = (value: string) => new Date(value).toLocaleString("pt-BR", { dateStyle: "short", timeStyle: "short" });
export const goalFailure = (reason: unknown) => hostReadError(reason, "Não foi possível concluir a operação.");

/** What the host would do if the goal went on now. */
export function nextActionText(next: GoalNextAction, stepTitle: (id: string) => string): string {
  switch (next.action) {
    case "verify": return `Conferir a resposta já recebida da etapa "${stepTitle(next.stepId)}", sem reenviar.`;
    case "finish": return "Fazer a verificação final. Todas as etapas foram concluídas.";
    case "send": return `Enviar a etapa "${stepTitle(next.stepId)}".`;
    case "retry": return `Repetir a etapa "${stepTitle(next.stepId)}", com um novo envio.`;
    case "replan": return `Replanejar. ${next.reason}`;
  }
}

export function checkText(check: GoalCriterionCheck): string {
  switch (check.kind) {
    case "command": return check.exitCode === null ? "O comando não terminou" : `O comando saiu com código ${check.exitCode}`;
    case "file": return check.exists ? "O host encontrou o arquivo" : "O host não encontrou o arquivo";
    case "operator_review": return check.accepted ? "Aceito por você" : "Recusado por você";
    case "operator_confirmation": return check.accepted ? "Confirmado por você, no lugar do host" : "Recusado por você, no lugar do host";
  }
}
