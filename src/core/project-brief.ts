import { randomUUID } from "node:crypto";

import type { ControlRoomStore } from "./control-room.js";

export interface ProjectBriefContent {
  objective: string;
  decisions: string;
  nextSteps: string;
  sourceTaskIds: string[];
}

export interface ProjectBrief extends ProjectBriefContent {
  projectId: string;
  revision: string;
  updatedAt: string;
}

export interface ProjectBriefInput extends ProjectBriefContent {
  /** Null starts a new brief; an existing brief must be saved against its reviewed revision. */
  expectedRevision: string | null;
}

const fields = { objective: 1_500, decisions: 4_000, nextSteps: 3_000 } as const;
const maxSources = 20;

function problem(message: string, statusCode: number): Error {
  return Object.assign(new Error(message), { statusCode });
}

export function getProjectBrief(store: Pick<ControlRoomStore, "getProject" | "getProjectBrief">, projectId: string): ProjectBrief | null {
  if (!store.getProject(projectId)) throw problem("Projeto não encontrado.", 404);
  return store.getProjectBrief(projectId);
}

export function saveProjectBrief(
  store: Pick<ControlRoomStore, "getProject" | "getTask" | "saveProjectBrief">,
  projectId: string,
  input: Record<string, unknown>,
): ProjectBrief {
  if (!store.getProject(projectId)) throw problem("Projeto não encontrado.", 404);
  const value = (key: keyof typeof fields): string => {
    const text = input[key];
    if (typeof text !== "string" || text.length > fields[key]) throw problem("Um dos campos da memória está inválido ou passou do limite de caracteres.", 400);
    return text.trim();
  };
  const expected = input.expectedRevision;
  if (expected !== null && (typeof expected !== "string" || !/^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i.test(expected))) {
    throw problem("Informe a versão atual da memória.", 400);
  }
  const ids = input.sourceTaskIds;
  if (!Array.isArray(ids) || ids.length > maxSources || !ids.every((id): id is string => typeof id === "string" && id.length > 0 && id.length <= 120)) {
    throw problem("Escolha até 20 tarefas de origem.", 400);
  }
  const sourceTaskIds = [...new Set(ids)];
  if (sourceTaskIds.some((id) => store.getTask(id)?.projectId !== projectId)) throw problem("A tarefa de origem não pertence a este projeto ou não existe mais.", 400);
  const brief: ProjectBrief = {
    projectId, revision: randomUUID(), updatedAt: new Date().toISOString(),
    objective: value("objective"), decisions: value("decisions"), nextSteps: value("nextSteps"), sourceTaskIds,
  };
  if (!store.saveProjectBrief(brief, expected)) throw problem("A memória mudou em outra janela. Recarregue antes de salvar.", 409);
  return brief;
}

/**
 * Resolves the exact reviewed version for one operation only. Task sources stay in the UI:
 * linking a task does not send its title, contents, files, or discussions to a provider.
 */
export function readProjectBriefContext(
  store: Pick<ControlRoomStore, "getProject" | "getProjectBrief">,
  projectId: string | null,
  revision: string,
): string {
  return projectBriefContext(readProjectBriefSelection(store, projectId, revision));
}

export function readProjectBriefSelection(
  store: Pick<ControlRoomStore, "getProject" | "getProjectBrief">,
  projectId: string | null,
  revision: string,
): ProjectBrief {
  if (!projectId) throw problem("Abra o chat do projeto para usar a memória.", 400);
  const brief = getProjectBrief(store, projectId);
  if (!brief || brief.revision !== revision) throw problem("A memória mudou. Revise a versão atual antes de anexar.", 409);
  return brief;
}

export function projectBriefContext(brief: ProjectBriefContent): string {
  return JSON.stringify({ objetivo: brief.objective, decisoesConfirmadas: brief.decisions, proximosPassos: brief.nextSteps });
}
