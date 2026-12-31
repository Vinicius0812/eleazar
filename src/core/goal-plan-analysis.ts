import { areaPathDecision, type EffectiveAutonomy } from "./autonomy-rules.js";
import { taskPriorities } from "./control-room.js";
import { hasSecret, sensitivePath } from "./coordination-review.js";
import type {
  GoalPlanAnalysis, GoalPlanContext, GoalPlanIssue, GoalPlanIssueCode, GoalStep, GoalStepDefinition, GoalWriteTarget
} from "./goal-plan-types.js";
import type { Goal, GoalCriterion } from "./goal-types.js";
import { scopesOverlap, type WriteScope } from "./write-scope.js";

/** Rules that need more than the shape of the plan. Pure: collects every problem instead of stopping at the first. */

const fold = (value: string) => value.normalize("NFC").toLowerCase();
const names = (ids: readonly string[]) => ids.join(", ");
type Report = (severity: GoalPlanIssue["severity"], code: GoalPlanIssueCode, stepIds: string[], message: string) => void;

/** Dependencies first, then priority, then position. `cyclic` is empty when every step could be ordered. */
export function orderGoalSteps(steps: readonly GoalStep[]): { order: GoalStep[]; cyclic: string[] } {
  const known = new Set(steps.map(({ id }) => id));
  const order: GoalStep[] = [];
  const done = new Set<string>();
  let rest = [...steps];
  while (rest.length) {
    const ready = rest.filter((step) => step.dependsOn.every((id) => done.has(id) || !known.has(id)));
    // Sorting is stable, so equal priorities keep the order of the plan.
    const next = ready.sort((a, b) => taskPriorities.indexOf(b.priority) - taskPriorities.indexOf(a.priority))[0];
    if (!next) break;
    order.push(next);
    done.add(next.id);
    rest = rest.filter((step) => step !== next);
  }
  // Steps that only come after the cycle are not part of the problem.
  for (let size = -1; size !== rest.length;) {
    size = rest.length;
    const needed = new Set(rest.flatMap(({ dependsOn }) => dependsOn));
    rest = rest.filter(({ id }) => needed.has(id));
  }
  return { order, cyclic: rest.map(({ id }) => id) };
}

/** What each step needs, directly or not. Safe with cycles. */
export function requirements(steps: readonly GoalStep[]): Map<string, Set<string>> {
  const byId = new Map(steps.map((step) => [step.id, step]));
  return new Map(steps.map((step) => {
    const found = new Set<string>();
    const queue = [...step.dependsOn];
    for (let id = queue.pop(); id !== undefined; id = queue.pop()) {
      if (found.has(id)) continue;
      found.add(id);
      queue.push(...byId.get(id)?.dependsOn ?? []);
    }
    return [step.id, found];
  }));
}

export function goalGraphIssues(steps: readonly GoalStep[]): GoalPlanIssue[] {
  const known = new Set(steps.map(({ id }) => id));
  const issues: GoalPlanIssue[] = steps.filter((step) => step.dependsOn.some((id) => !known.has(id))).map(({ id }) => (
    { code: "unknown_dependency", severity: "error", stepIds: [id], message: `A etapa ${id} depende de uma etapa que não existe.` }));
  const { cyclic } = orderGoalSteps(steps);
  if (cyclic.length) issues.push({ code: "cycle", severity: "error", stepIds: cyclic, message: `As dependências formam um ciclo: ${names(cyclic)}.` });
  return issues;
}

/** Canonical form of a target from the registrations alone. Null when its Area or folder is not registered. */
function registeredScope(target: GoalWriteTarget, { references }: GoalPlanContext): WriteScope | null {
  const area = target.areaId === null ? null : references.areas.find(({ id }) => id === target.areaId);
  const directoryId = area ? area.directoryId : target.directoryId ?? references.project?.directoryIds[0];
  if (area === undefined || directoryId === undefined) return null;
  const parts = `${area?.path ?? "."}/${target.path}`.split("/").filter((part) => part && part !== ".");
  const path = fold(`/${[directoryId, ...parts].join("/")}`);
  return { targets: [{ path, ids: [path] }] };
}

export function targetsOverlap(left: GoalWriteTarget, right: GoalWriteTarget, context: GoalPlanContext): boolean {
  const overlap = (resolve: (target: GoalWriteTarget) => WriteScope | null) => {
    const a = resolve(left);
    const b = resolve(right);
    return a !== null && b !== null && scopesOverlap(a, b);
  };
  return overlap((target) => registeredScope(target, context)) || (context.resolveScope !== undefined && overlap(context.resolveScope));
}

/** Two criteria that ask for the same check, whatever their names. */
function criterionKey(criterion: GoalCriterion): string | null {
  if (criterion.kind === "operator_review") return null;
  return JSON.stringify(criterion.kind === "command"
    ? [criterion.directoryId, criterion.executable, criterion.args, criterion.expectedExitCode]
    : [criterion.directoryId, criterion.path, criterion.expectation]);
}

function checkPolicy(step: GoalStep, context: GoalPlanContext, report: Report): void {
  const policyOf = (areaId: string | null): EffectiveAutonomy | undefined => context.autonomy.find((item) => item.areaId === areaId)?.policy;
  const roots: ReadonlyArray<string | null> = step.areaIds.length ? step.areaIds : [null];
  if (roots.some((areaId) => (policyOf(areaId)?.rules.read ?? "deny") === "deny")) {
    report("error", "policy_denied", [step.id], `A política não permite a leitura exigida pela etapa ${step.id}.`);
  }
  const actions = (["create", "edit"] as const).filter((action) => step.permissions[action]);
  for (const target of step.permissions.targets) {
    const policy = policyOf(target.areaId);
    // `areaPathDecision` allows everything without a policy. Here the absence refuses.
    if (!policy || actions.some((action) => areaPathDecision(policy, target.path, action) === "deny")) {
      report("error", "policy_denied", [step.id], `A política não permite a escrita pedida pela etapa ${step.id}.`);
      continue;
    }
    const prefix = target.path === "." ? "" : `${fold(target.path)}/`;
    if (policy.paths.some(({ path, access }) => access !== "review" && fold(path).startsWith(prefix))) {
      report("warning", "policy_partial", [step.id], `A política protege parte do destino de escrita da etapa ${step.id}.`);
    }
  }
}

function checkScope(goal: Goal, step: GoalStep, context: GoalPlanContext, report: Report): void {
  const { definition } = goal;
  const { id, areaIds, permissions } = step;
  const { project, areas } = context.references;
  if (step.projectId !== definition.projectId) report("error", "project_scope", [id], `A etapa ${id} está fora do projeto da meta.`);
  if (definition.areaIds.length && !areaIds.length) report("error", "area_scope", [id], `A etapa ${id} precisa indicar as Áreas da meta em que atua.`);
  if (areaIds.some((areaId) => (definition.areaIds.length > 0 && !definition.areaIds.includes(areaId)) ||
    !areas.some((area) => area.id === areaId && area.projectId === definition.projectId && area.state === "active"))) {
    report("error", "area_scope", [id], `A etapa ${id} usa uma Área fora da meta ou indisponível.`);
  }
  const directories = project?.directoryIds ?? [];
  if (permissions.targets.some(({ areaId, directoryId }) => areaId === null
    ? areaIds.length > 0 || (directoryId !== null && !directories.includes(directoryId))
    : !areaIds.includes(areaId))) {
    report("error", "write_scope", [id], `A etapa ${id} pede escrita fora do próprio escopo.`);
  }
  if (permissions.targets.some(({ path }) => sensitivePath(path))) {
    report("error", "sensitive_path", [id], `A etapa ${id} pede escrita em um arquivo que costuma guardar segredos.`);
  }
  if (step.criteria.some((item) => item.kind !== "operator_review" && item.directoryId !== null && !directories.includes(item.directoryId))) {
    report("error", "criterion_scope", [id], `Um critério da etapa ${id} aponta para uma pasta fora do projeto.`);
  }
}

function checkStep(goal: Goal, step: GoalStep, context: GoalPlanContext, report: Report): void {
  const { id, suggested, estimates, limits, criteria } = step;
  checkScope(goal, step, context, report);
  checkPolicy(step, context, report);
  if (hasStepSecret(step)) report("error", "secret", [id], `A etapa ${id} parece conter um segredo. Remova-o.`);
  if (suggested) {
    const models = context.models && Object.hasOwn(context.models, suggested.provider) ? context.models[suggested.provider] : undefined;
    if (!goal.definition.allowedProviders.includes(suggested.provider) || !context.references.providers.includes(suggested.provider)) {
      report("error", "provider", [id], `A etapa ${id} sugere um provedor que a meta não permite.`);
    } else if (suggested.model !== null && !models) {
      report("warning", "model", [id], `Não foi possível conferir o modelo sugerido na etapa ${id}.`);
    } else if (suggested.model !== null && !models?.includes(suggested.model)) {
      report("error", "model", [id], `A etapa ${id} sugere um modelo que o provedor não oferece.`);
    }
  }
  if ((estimates.tokens ?? 0) > limits.maxTokens || (estimates.durationMinutes ?? 0) > limits.maxDurationMinutes) {
    report("error", "estimate", [id], `A estimativa da etapa ${id} passa do próprio teto.`);
  }
  const inherited = goal.definition.criteria.filter((item) => step.goalCriterionIds.includes(item.id));
  const keys = [...inherited, ...criteria].map(criterionKey).filter((key) => key !== null);
  if (new Set(keys).size !== keys.length) report("warning", "repeated_criterion", [id], `A etapa ${id} repete a mesma verificação.`);
  const { targets } = step.permissions;
  if (targets.some((target, index) => targets.slice(index + 1).some((other) => targetsOverlap(target, other, context)))) {
    report("warning", "redundant_target", [id], `Os destinos de escrita da etapa ${id} se sobrepõem.`);
  }
}

function hasStepSecret(step: GoalStepDefinition): boolean {
  const criteria = step.criteria.flatMap((item) => [item.description, ...(item.kind === "command" ? [...item.args, item.args.join(" ")] : [])]);
  return [step.title, step.description, step.instructions, ...criteria].some(hasSecret);
}

export function analyzeGoalPlan(goal: Goal, steps: readonly GoalStep[], context: GoalPlanContext): GoalPlanAnalysis {
  const issues = goalGraphIssues(steps);
  const report: Report = (severity, code, stepIds, message) => { issues.push({ code, severity, stepIds, message }); };
  const { criteria, limits } = goal.definition;
  // What is finished only matters for coverage and order: it no longer spends, writes or depends on registrations.
  const open = steps.filter(({ status }) => status !== "completed");
  for (const step of open) checkStep(goal, step, context, report);

  const goalCriteria = new Set(criteria.map(({ id }) => id));
  for (const { id, goalCriterionIds } of steps) {
    if (goalCriterionIds.some((item) => !goalCriteria.has(item))) report("error", "unknown_criterion", [id], `A etapa ${id} cita um critério que a meta não tem.`);
  }
  const covered = new Set(steps.flatMap(({ goalCriterionIds }) => goalCriterionIds));
  const uncovered = [...goalCriteria].filter((id) => !covered.has(id));
  if (uncovered.length) report("error", "uncovered_criterion", [], `Nenhuma etapa cobre estes critérios da meta: ${names(uncovered)}.`);

  const needs = requirements(steps);
  const sorted = orderGoalSteps(steps);
  const cyclic = sorted.cyclic.length > 0;
  if (!cyclic) {
    for (const { id, dependsOn } of open) {
      const redundant = dependsOn.filter((item) => dependsOn.some((other) => other !== item && needs.get(other)?.has(item)));
      if (redundant.length) report("warning", "redundant_dependency", [id], `A etapa ${id} já depende indiretamente de: ${names(redundant)}.`);
    }
  }

  const work = (step: GoalStep) => JSON.stringify([fold(step.instructions).trim().replace(/\s+/g, " "),[...step.areaIds].sort(),
    step.permissions.targets.map((target) => JSON.stringify([target.areaId, target.directoryId, fold(target.path)])).sort()]);
  open.forEach((left, index) => {
    for (const right of open.slice(index + 1)) {
      const pair = [left.id, right.id];
      if (work(left) === work(right)) report("error", "duplicate_step", pair, `As etapas ${names(pair)} pedem o mesmo trabalho.`);
      else if (fold(left.title) === fold(right.title)) report("warning", "repeated_title", pair, `As etapas ${names(pair)} têm o mesmo título.`);
      const independent = !needs.get(left.id)?.has(right.id) && !needs.get(right.id)?.has(left.id);
      if (independent && left.permissions.targets.some((a) => right.permissions.targets.some((b) => targetsOverlap(a, b, context)))) {
        report("error", "write_conflict", pair, `As etapas ${names(pair)} escrevem no mesmo local sem depender uma da outra. Defina a ordem ou separe os destinos.`);
      }
    }
  });

  const total = (read: (step: GoalStep) => number) => open.reduce((sum, step) => sum + read(step), 0);
  if (total((step) => step.limits.maxTokens) > limits.maxTokens - goal.usage.tokens) {
    report("error", "token_limit", [], "Os tetos de tokens das etapas passam do que resta na meta.");
  }
  if (total((step) => step.limits.maxAttempts) > limits.maxAttempts - goal.usage.attempts) {
    report("error", "attempt_limit", [], "Os tetos de tentativas das etapas passam do que resta na meta.");
  }
  const serialMinutes = total((step) => step.limits.maxDurationMinutes);
  if (cyclic) return { issues, order: [], parallelGroups: [], longestPathMinutes: null, serialMinutes };

  const placed = new Map<string, { level: number; end: number }>();
  const parallelGroups: string[][] = [];
  let longestPathMinutes = 0;
  for (const step of sorted.order) {
    const before = step.dependsOn.flatMap((id) => placed.get(id) ?? []);
    const level = Math.max(-1, ...before.map((item) => item.level)) + 1;
    const end = Math.max(0, ...before.map((item) => item.end)) + (step.status === "completed" ? 0 : step.limits.maxDurationMinutes);
    placed.set(step.id, { level, end });
    (parallelGroups[level] ??= []).push(step.id);
    longestPathMinutes = Math.max(longestPathMinutes, end);
  }
  const available = (Date.parse(limits.deadline) - context.now.getTime()) / 60_000;
  if (longestPathMinutes > available) report("error", "time_limit", [], "Os tetos de tempo das etapas passam do prazo da meta, mesmo em paralelo.");
  else if (serialMinutes > available) report("warning", "serial_time", [], "Uma etapa por vez, os tetos de tempo passam do prazo da meta.");
  return { issues, order: sorted.order.map(({ id }) => id), parallelGroups, longestPathMinutes, serialMinutes };
}
