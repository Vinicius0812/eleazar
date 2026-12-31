import { lstatSync } from "node:fs";

import { autonomyAllowsRead } from "../core/autonomy-rules.js";
import type { ControlRoomService } from "../core/control-room-service.js";
import { sensitivePath } from "../core/coordination-review.js";
import type { GoalStep } from "../core/goal-plan-types.js";
import { goalAutonomy } from "../core/goal-policy.js";
import type { GoalCriterionSource, GoalReview, GoalRunStore, GoalStepAttempt, GoalStepChecks, GoalStepScope, GoalVerifier } from "../core/goal-run-types.js";
import type { Goal, GoalCriterion, GoalCriterionCheck } from "../core/goal-types.js";
import { checkedPath, safeSegments } from "./file-explorer.js";
import type { GoalWorktrees } from "./goal-worktrees.js";
import { eligible, ProjectAreas } from "./project-areas.js";

export interface LocalGoalVerifierOptions {
  service: ControlRoomService;
  runs: Pick<GoalRunStore, "listGoalReviews">;
  /** A goal with a worktree is only observed there. */
  worktrees?: Pick<GoalWorktrees, "locate" | "assertIntact"> | undefined;
  now?: () => Date;
}

/** Which verification it is: of one answered attempt, or the final one of the goal when both are null. */
export interface GoalVerificationTarget { goal: Goal; planVersion: number; step: GoalStep | null; attempt: Pick<GoalStepAttempt, "id"> | null }

export interface GoalCriterionInspection {
  source: GoalCriterionSource;
  criterion: GoalCriterion;
  /** Null: still waits for the operator. */
  check: GoalCriterionCheck | null;
  /** Why the host could not observe it. Null when it could, or when the criterion belongs to the operator. */
  hostIssue: string | null;
}

type FileCriterion = Extract<GoalCriterion, { kind: "file" }>;
type Observation = { exists: boolean } | { issue: string };
const fold = (path: string) => path.normalize("NFC").toLowerCase();
const noCommands = "O Eleazar não executa comandos, testes nem builds para verificar metas.";
const unavailable = "O host não conseguiu conferir o caminho com segurança.";

/**
 * Observes with the eyes of the host only. It never opens a file, runs a process or receives the text of an agent. Whatever
 * it cannot observe waits for a recorded decision of the operator, which never replaces something the host did observe.
 */
export class LocalGoalVerifier implements GoalVerifier {
  readonly #areas: ProjectAreas;
  constructor(private readonly options: LocalGoalVerifierOptions) { this.#areas = new ProjectAreas(options.service); }

  /** A lost isolation refuses the verification itself, so not even a decision of the operator completes the step. */
  async verifyStep({ goal, step, attempt, signal }: GoalStepScope & { attempt: GoalStepAttempt }): Promise<GoalStepChecks> {
    await this.options.worktrees?.assertIntact(goal.id, signal);
    const found = this.inspect({ goal, planVersion: attempt.planVersion, step, attempt });
    const of = (source: GoalCriterionSource) => found.flatMap((item) => item.source === source && item.check ? [item.check] : []);
    return { goal: of("goal"), step: of("step") };
  }

  async verifyGoal({ run, goal, signal }: Omit<GoalStepScope, "step">): Promise<GoalCriterionCheck[]> {
    await this.options.worktrees?.assertIntact(goal.id, signal);
    return this.inspect({ goal, planVersion: run.planVersion, step: null, attempt: null }).flatMap(({ check }) => check ?? []);
  }

  inspect({ goal, planVersion, step, attempt }: GoalVerificationTarget): GoalCriterionInspection[] {
    const { definition, definitionVersion } = goal;
    const reviews = this.options.runs.listGoalReviews(goal.id).filter((item) =>
      item.planVersion === planVersion && item.definitionVersion === definitionVersion && item.attemptId === (attempt?.id ?? null));
    const wanted: Array<{ source: GoalCriterionSource; criterion: GoalCriterion }> = [
      ...definition.criteria.filter(({ id }) => !step || step.goalCriterionIds.includes(id)).map((criterion) => ({ source: "goal" as const, criterion })),
      ...(step?.criteria ?? []).map((criterion) => ({ source: "step" as const, criterion }))
    ];
    return wanted.map(({ source, criterion }): GoalCriterionInspection => {
      const base = { criterionId: criterion.id, definitionVersion };
      const decision = reviews.filter((item) => item.source === source && item.criterionId === criterion.id).at(-1);
      const human = (kind: "operator_review" | "operator_confirmation", review: GoalReview | undefined): GoalCriterionCheck | null =>
        review ? { ...base, kind, accepted: review.accepted, checkedAt: review.at } : null;
      if (criterion.kind === "operator_review") return { source, criterion, hostIssue: null, check: human("operator_review", decision) };
      const observed: Observation = criterion.kind === "command" ? { issue: noCommands } : this.#file(goal, criterion);
      if ("issue" in observed) return { source, criterion, hostIssue: observed.issue, check: human("operator_confirmation", decision) };
      const checkedAt = (this.options.now?.() ?? new Date()).toISOString();
      return { source, criterion, hostIssue: null, check: { ...base, kind: "file", exists: observed.exists, checkedAt } };
    });
  }

  /** The original errors may have absolute paths, so only fixed texts leave here. */
  #file(goal: Goal, criterion: FileCriterion): Observation {
    try { return this.#observe(goal, criterion); } catch { return { issue: unavailable }; }
  }

  #observe({ id: goalId, definition }: Goal,{ directoryId, path }: FileCriterion): Observation {
    const { service } = this.options;
    const { projectId, areaIds } = definition;
    const directories = service.getProject(projectId)?.directories ?? [];
    const directory = directoryId === null ? directories[0] : directories.find(({ id }) => id === directoryId);
    if (!directory) return { issue: "A pasta do critério não está cadastrada no projeto." };
    const parts = safeSegments(path);
    if (!parts.length || parts.some((part) => !eligible(part)) || sensitivePath(path)) return { issue: "O caminho é reservado: oculto, de dependências, de build ou de credenciais." };

    // Areas never overlap, so at most one has the path. The policy is the one a step in that place would have.
    const area = service.store.listAreas(projectId).find((item) => item.directoryId === directory.id && fold(`${path}/`).startsWith(`${fold(item.path)}/`));
    if (areaIds.length && (!area || !areaIds.includes(area.id))) return { issue: "O caminho está fora das Áreas da meta." };
    // Refuses an Area that was archived or whose folder is another one now.
    if (area) this.#areas.executionScope(projectId, area.id);
    const { policy } = goalAutonomy(service.store, { ...definition, areaIds: area ? [area.id] : [] })[0]!;
    if (!autonomyAllowsRead(policy, area ? path.slice(area.path.length + 1) : path)) return { issue: "A política não libera a leitura deste caminho." };

    // The root first: without it, a missing folder would look like an absent file.
    const root = this.options.worktrees?.locate(goalId, directory.id)?.path ?? directory.path;
    const { rootIdentity } = checkedPath(root, []);
    let exists = true;
    try {
      const info = lstatSync(checkedPath(root, parts).absolute);
      if (!info.isFile() || info.nlink !== 1) return { issue: "O caminho não é um arquivo comum." };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      exists = false;
    }
    return checkedPath(root, []).rootIdentity === rootIdentity ? { exists } : { issue: unavailable };
  }
}
