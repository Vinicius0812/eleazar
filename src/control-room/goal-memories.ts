import { z } from "zod";

import type { ControlRoomService } from "../core/control-room-service.js";
import { statusError } from "../core/errors.js";
import type { GoalPlanStore } from "../core/goal-plan-types.js";
import type { GoalStepScope } from "../core/goal-run-types.js";
import type { Goal } from "../core/goal-types.js";
import { goalFields, invalid } from "../core/goal.js";
import { maxSelectedMemories, selectMemories } from "../core/project-memory.js";

const { id, key, version } = goalFields;
const selectionSchema = z.array(z.strictObject({ stepId: key, id, version })).max(30 * maxSelectedMemories).default([]);

/** Versions by step. Only ids: the text is read again, with its approval, right before each prompt. */
export type GoalMemorySelection = ReadonlyMap<string, ReadonlyArray<{ id: string; version: number }>>;

/**
 * Project memories the operator chose, one by one, in the request that started a run. They are valid only for that run and
 * are kept only in memory: another start, also after a restart, sends none unless they are chosen again.
 */
export class GoalStepMemories {
  #current: { runId: string; selection: GoalMemorySelection } | null = null;
  constructor(private readonly options: { service: ControlRoomService; plans: Pick<GoalPlanStore, "getGoalPlan"> }) {}

  /** Refuses the start, instead of the step later, when a version is not approved in the exact scope of its step. */
  check(goal: Goal, input: unknown): GoalMemorySelection {
    const parsed = selectionSchema.safeParse(input);
    if (!parsed.success) throw invalid("Seleção de memórias inválida", parsed.error.issues);
    const selection = new Map<string, Array<{ id: string; version: number }>>();
    for (const { stepId, ...item } of parsed.data) selection.set(stepId, [...selection.get(stepId) ?? [], item]);
    const steps = this.options.plans.getGoalPlan(goal.id)?.plan.steps ?? [];
    for (const [stepId, items] of selection) {
      const step = steps.find((candidate) => candidate.id === stepId);
      if (!step || step.status === "completed") throw statusError(`A etapa ${stepId} não existe no plano atual ou já foi concluída.`, 400);
      selectMemories(this.options.service.store, goal.definition.projectId, step.areaIds[0] ?? null, items);
    }
    return selection;
  }

  /** Only one run exists at a time, so the previous selection is dropped. */
  use(runId: string, selection: GoalMemorySelection): void { this.#current = { runId, selection }; }

  of({ run, step }: Pick<GoalStepScope, "run" | "step">): ReadonlyArray<{ id: string; version: number }> {
    return this.#current?.runId === run.id ? this.#current.selection.get(step.id) ?? [] : [];
  }
}
