import { randomUUID } from "node:crypto";
import { statSync } from "node:fs";

import type { ProviderName } from "../core/contracts.js";
import type { ControlRoomService } from "../core/control-room-service.js";
import { conflict, statusError } from "../core/errors.js";
import { assertGoalReferences, createGoal, parseGoalDefinition, parseGoalTransition, updateGoalDefinition } from "../core/goal.js";
import { goalAutonomy, goalPermissions } from "../core/goal-policy.js";
import { goalLimitReached, transitionGoal } from "../core/goal-state.js";
import type {
  Goal, GoalAuditEvent, GoalChange, GoalDefinition, GoalDetails, GoalFilter, GoalHistory, GoalService, GoalStore, GoalValidation
} from "../core/goal-types.js";
import { ProjectAreas } from "./project-areas.js";

export interface LocalGoalServiceOptions {
  store: GoalStore;
  service: ControlRoomService;
  /** Ids of the registered providers. Reading them must not start or query any provider. */
  providers: () => readonly ProviderName[];
  /** After an edit or a cancellation was saved, so a planning in progress can stop. */
  onChanged?: (goalId: string) => void;
  now?: () => Date;
}

/**
 * Registration of goals by the operator. It has no executor, task or provider, and `transition` is left out on purpose:
 * planning and approval belong to `LocalGoalPlanService`, so the only move offered here is the cancellation.
 */
export class LocalGoalService implements Omit<GoalService, "transition"> {
  readonly #areas: ProjectAreas;
  constructor(private readonly options: LocalGoalServiceOptions) { this.#areas = new ProjectAreas(options.service); }

  /** The same checks of `create`, without writing. */
  validate(input: unknown): GoalValidation {
    const definition = parseGoalDefinition(input, this.#now());
    this.#assertReferences(definition);
    const { store } = this.options.service;
    return { definition, autonomy: goalAutonomy(store, definition), permissions: goalPermissions(store, definition) };
  }

  create(input: unknown): Goal {
    const change = createGoal(input, { id: randomUUID(), now: this.#now() });
    this.#assertReferences(change.goal.definition);
    this.options.store.createGoal(change);
    return change.goal;
  }

  get(id: string): Goal {
    const goal = this.options.store.getGoal(id);
    if (!goal) throw statusError("Meta não encontrada.", 404);
    return goal;
  }

  details(id: string): GoalDetails {
    const goal = this.get(id);
    const referenceIssue = this.#referenceIssue(goal.definition);
    return {
      goal, archived: this.events(id).some(({ action }) => action === "archived"), limitReached: goalLimitReached(goal, this.#now()), referenceIssue,
      autonomy: referenceIssue === null ? goalAutonomy(this.options.service.store, goal.definition) : null,
      permissions: referenceIssue === null ? goalPermissions(this.options.service.store, goal.definition) : null
    };
  }

  list(filter: GoalFilter): Goal[] {
    if (filter.projectId !== undefined && !this.options.service.getProject(filter.projectId)) throw statusError("Projeto não encontrado.", 404);
    return this.options.store.listGoals(filter);
  }

  update(id: string, input: unknown, expectedRevision: number): Goal {
    const goal = this.get(id);
    const { permissions } = goal.definition;
    // A client that does not know the permissions must not drop them by leaving them out.
    const complete = permissions && typeof input === "object" && input !== null && !("permissions" in input) ? { ...input, permissions } : input;
    const change = updateGoalDefinition(goal, complete, expectedRevision, this.#now());
    this.#assertReferences(change.goal.definition);
    return this.#replace(change, expectedRevision);
  }

  /** Only in a draft, like any edit: reopening the goal already dropped its approval. */
  choosePermissions(id: string, permissions: unknown, expectedRevision: number): Goal {
    if (permissions === undefined) throw statusError("Informe em permissions o perfil da meta.", 400);
    return this.update(id, { ...this.get(id).definition, permissions }, expectedRevision);
  }

  /** Always possible in an open goal, even when its project or Areas are no longer available. */
  cancel(id: string, expectedRevision: number, reason: unknown = null): Goal {
    const request = parseGoalTransition({ to: "cancelled", expectedRevision, reason });
    return this.#replace(transitionGoal(this.get(id), { ...request, actor: "operator" }, this.#now()), expectedRevision);
  }

  archive(id: string, expectedRevision: number): Goal {
    this.get(id);
    if (!this.options.store.archiveGoal(id, expectedRevision, this.#now())) throw changed();
    return this.get(id);
  }

  events(id: string): GoalAuditEvent[] {
    this.get(id);
    return this.options.store.listGoalEvents(id);
  }

  history(id: string): GoalHistory {
    return { events: this.events(id), definitions: this.options.store.listGoalDefinitions(id) };
  }

  #now(): Date { return this.options.now?.() ?? new Date(); }

  /** The store compares the revision again inside its transaction, so another writer may still win here. */
  #replace(change: GoalChange, expectedRevision: number): Goal {
    if (!this.options.store.replaceGoal(change, expectedRevision)) throw changed();
    this.options.onChanged?.(change.goal.id);
    return change.goal;
  }

  #assertReferences(definition: GoalDefinition): void {
    const project = this.options.service.getProject(definition.projectId);
    assertGoalReferences(definition, {
      project: project ? { id: project.id, directoryIds: project.directories.map(({ id }) => id) } : null,
      areas: project && definition.areaIds.length ? this.#areas.overview(project.id) : [],
      providers: this.options.providers()
    });
    // Null, in a criterion or as the scope of the whole project, is the primary folder.
    const used = new Set(definition.criteria.flatMap((item) => item.kind === "operator_review" ? [] : [item.directoryId]));
    if (!definition.areaIds.length) used.add(null);
    for (const directoryId of used) {
      const directory = directoryId === null ? project!.directories[0] : project!.directories.find(({ id }) => id === directoryId);
      if (!directory || !isFolder(directory.path)) throw conflict("Uma das pastas da meta não está disponível.");
    }
  }

  #referenceIssue(definition: GoalDefinition): string | null {
    try { this.#assertReferences(definition); return null; }
    catch (error) {
      // Only refusals with a status were written for the operator. Anything else is a defect and must not be hidden.
      if (error instanceof Error && "statusCode" in error) return error.message;
      throw error;
    }
  }
}

function changed(): Error { return conflict("A meta mudou. Recarregue antes de continuar."); }
function isFolder(path: string): boolean {
  try { return statSync(path).isDirectory(); } catch { return false; }
}
