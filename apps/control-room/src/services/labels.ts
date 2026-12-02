import type { ExecutionStatus, ProjectIsolation, TaskStatus } from "./contracts.js";

/**
 * The words the interface uses for states, everywhere: task screen, board, side panel and history.
 * The API keeps its own identifiers; only what the operator reads lives here.
 */
export const taskStatusLabel: Record<TaskStatus, string> = {
  queued: "Na fila",
  planning: "Preparando",
  running: "Trabalhando",
  waiting_approval: "Aguardando aprovação",
  completed: "Pronta para revisar",
  failed: "Parou com erro",
  cancelled: "Cancelada",
};

/** A round ("Rodada") is one turn of an agent in a task; a finished one is simply done. */
export const runStatusLabel: Record<ExecutionStatus, string> = {
  planned: "Preparando",
  running: "Trabalhando",
  completed: "Concluída",
  failed: "Parou com erro",
  cancelled: "Cancelada",
};

/** Where agents work: a separate copy (branch + worktree) per task, or the project's own folder. */
export const isolationLabel: Record<ProjectIsolation, string> = { worktree: "Cópia separada", direct: "Na própria pasta" };
