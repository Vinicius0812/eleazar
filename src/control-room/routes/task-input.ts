import { taskKinds, type EditPolicy, type TaskKind } from "../../core/contracts.js";
import { isTaskPriority } from "../../core/control-room-service.js";
import type { TaskPriority } from "../../core/control-room.js";
import { purposeChoice } from "../../core/purpose-defaults.js";
import { arrayOfStrings, optionalString, type JsonBody } from "../http.js";
import type { ProjectAreas } from "../project-areas.js";
import type { CreateAndStartOptions } from "../task-executor.js";

/** Fields that would widen a turn beyond the folders already approved. */
const scopeFields = ["additionalDirectories", "additionalRoots", "extraDirectories", "scopeRoots", "scopePath", "scope", "expandedScope", "roots", "managedWorktreeRoots"];

/** Prompt suffix with the references of an Area task; refuses any other context or a wider scope. */
export function getAreaTaskContext(areas: ProjectAreas, projectId: string, areaId: string, body: JsonBody): string {
  const { references } = areas.references(projectId, areaId, body.references, false);
  if ([...scopeFields, "images", "imageIds", "includeReferenceContents", "projectBriefRevision"].some((key) => Object.hasOwn(body, key))) {
    throw new Error("Contexto ou ampliação indisponível para tarefas de Área.");
  }
  return references.length ? "\n\nArquivos e pastas de referência (caminhos relativos à Área):\n" + JSON.stringify(references.flatMap((ref) => "path" in ref ? [{ kind: ref.kind, path: ref.path || "." }] : [])) : "";
}

export function rejectAreaTask(body: JsonBody): void {
  if (Object.hasOwn(body, "areaId")) throw new Error("Esta operação não aceita definir ou trocar a Área.");
}

export function turnEditPolicy(body: JsonBody): EditPolicy {
  rejectAreaTask(body);
  if (Object.hasOwn(body, "autonomy") || Object.hasOwn(body, "policy")) throw new Error("Use as configurações de autonomia para definir o perfil.");
  if ([...scopeFields, "directoryIds"].some((key) => Object.hasOwn(body, key))) throw new Error("Ampliação de escopo por turno indisponível: os locks e a atribuição de arquivos só cobrem os diretórios já aprovados na tarefa.");
  if (body.editPolicy === undefined) return "scope";
  if (body.editPolicy !== "scope" && body.editPolicy !== "review") throw new Error("Política de edição inválida.");
  return body.editPolicy;
}

/** `execute` of POST /tasks: absent or false creates only; true or an object also starts the task. */
export function executeOptions(value: unknown): CreateAndStartOptions | null {
  if (value === undefined || value === false || value === null) return null;
  if (value === true) return {};
  if (typeof value !== "object" || Array.isArray(value)) throw new Error("Campo invalido: execute");
  const body = value as JsonBody;
  const choice = purposeChoice(body.provider, body.model);
  const editPolicy = turnEditPolicy(body);
  return { ...(choice ? { provider: choice.provider } : {}), ...(choice?.model ? { model: choice.model } : {}), editPolicy };
}

/** Priority and kind of a task or template, both optional. */
export function taskClassification(body: JsonBody): { priority?: TaskPriority; kind?: TaskKind } {
  const priority = optionalString(body, "priority");
  const kind = optionalString(body, "kind");
  if (priority && !isTaskPriority(priority)) throw new Error("Prioridade invalida.");
  if (kind && !taskKinds.includes(kind as TaskKind)) throw new Error("Tipo de tarefa invalido.");
  return { ...(priority ? { priority: priority as TaskPriority } : {}), ...(kind ? { kind: kind as TaskKind } : {}) };
}

/** Agent profile and skills chosen for a new task. */
export function taskGuidance(body: JsonBody): { agentProfileId?: string; skillIds?: string[] } {
  const agentProfileId = optionalString(body, "agentProfileId");
  const skillIds = body.skillIds === undefined ? undefined : arrayOfStrings(body.skillIds, "skillIds");
  return { ...(agentProfileId ? { agentProfileId } : {}), ...(skillIds?.length ? { skillIds } : {}) };
}
