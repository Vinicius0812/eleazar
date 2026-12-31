import { describe, expect, it } from "vitest";
import type { EffectiveAutonomy } from "../src/core/autonomy-rules.js";
import { analyzeGoalPlan } from "../src/core/goal-plan-analysis.js";
import { createGoalPlan, parseGoalPlanProposal, restoreGoalPlan, reviseGoalPlan } from "../src/core/goal-plan.js";
import type { GoalPlan, GoalPlanContext, GoalStepDefinition, GoalStepStatus, GoalWriteTarget } from "../src/core/goal-plan-types.js";
import { goalPlanAutonomy } from "../src/core/goal-policy.js";
import { transitionGoal } from "../src/core/goal-state.js";
import type { Goal } from "../src/core/goal-types.js";
import { createGoal } from "../src/core/goal.js";

const now = new Date("2026-01-10T12:00:00.000Z");
const check = { id: "tests", description: "Testes passam", kind: "command" as const, directoryId: null, executable: "npm", args: ["run", "check"], expectedExitCode: 0 };
const definition = {
  title: "Meta", objective: "Objetivo", criteria: [check, { id: "review", description: "Revisão", kind: "operator_review" }],
  projectId: "project-1", areaIds: ["core", "ui"], priority: "normal",
  limits: { deadline: "2026-01-10T14:00:00.000Z", maxTokens: 1_000, maxAttempts: 10, maxStepsWithoutProgress: 2 },
  allowedProviders: ["sample-agent"], routingStrategy: "balanced", autonomyProfile: "automatic"
};
function planning(change: object = {}): Goal {
  const goal = createGoal({ ...definition, ...change }, { id: "goal-1", now }).goal;
  return transitionGoal(goal, { to: "planning", actor: "operator", expectedRevision: 1, reason: null }, now).goal;
}

const policy = (change: Partial<EffectiveAutonomy> = {}): EffectiveAutonomy =>
  ({ profile: "advanced", rules: { read: "allow", create: "allow", edit: "ask" }, paths: [], ...change });
const area = (id: string, path: string, directoryId = "dir-1") => ({ id, projectId: "project-1", directoryId, name: id, path, state: "active" as const });
const context = (change: Partial<GoalPlanContext> = {}): GoalPlanContext => ({
  now,
  references: { project: { id: "project-1", directoryIds: ["dir-1", "dir-2"] }, areas: [area("core", "src/core"), area("ui", "src/ui")], providers: ["sample-agent", "other"] },
  autonomy: [null, "core", "ui"].map((areaId) => ({ areaId, policy: policy() })),
  models: { "sample-agent": ["small"] },
  ...change
});

const write = (areaId: string | null, path = ".", directoryId: string | null = null): GoalWriteTarget => ({ areaId, directoryId, path });
const writes = (...targets: GoalWriteTarget[]) => ({ create: true, edit: true, targets });
const step = (id: string, change: Partial<GoalStepDefinition> = {}): GoalStepDefinition => ({
  id, title: `Etapa ${id}`, description: "Descrição", instructions: `Fazer ${id}`, projectId: "project-1", areaIds: ["core"], dependsOn: [],
  goalCriterionIds: ["tests", "review"], criteria: [], suggested: null, estimates: { tokens: null, durationMinutes: null },
  limits: { maxTokens: 100, maxDurationMinutes: 30, maxAttempts: 2 }, permissions: { create: false, edit: false, targets: [] }, priority: "normal", ...change
});
const proposal = (...steps: unknown[]) => ({ summary: "Resumo", steps });
const analyze = (steps: GoalStepDefinition[], given = context(), goal = planning()) =>
  analyzeGoalPlan(goal, steps.map((item) => ({ ...item, status: "pending" as const })), given);
const codes = (...args: Parameters<typeof analyze>) => analyze(...args).issues.map(({ code, severity }) => `${severity}:${code}`);
const status = (statusCode: number) => expect.objectContaining({ statusCode });

describe("goal plan proposal", () => {
  it("creates the first version with pending steps and optional estimates", () => {
    const { estimates: _estimates, suggested: _suggested, ...minimal } = step("a");
    const { plan, analysis } = createGoalPlan(planning(), proposal(minimal), "planner", context());
    expect(plan).toMatchObject({ goalId: "goal-1", goalDefinitionVersion: 1, version: 1, origin: "planner" });
    expect(plan.steps[0]).toMatchObject({ status: "pending", suggested: null, estimates: { tokens: null, durationMinutes: null } });
    expect(analysis.issues).toEqual([]);
    expect(restoreGoalPlan(JSON.parse(JSON.stringify(plan)))).toEqual(plan);
  });

  it.each<[string, unknown]>([
    ["null", null], ["text", "plano"], ["no steps", proposal()],
    ["too many steps", proposal(...Array.from({ length: 31 }, (_, index) => step(`s${index}`)))],
    ["repeated id", proposal(step("a"), step("a"))],
    ["state set by the planner", proposal({ ...step("a"), status: "completed" })],
    ["approval set by the planner", { ...proposal(step("a")), approved: true }],
    ["publication", proposal({ ...step("a"), permissions: { create: false, edit: false, targets: [], push: true } })],
    ["bidi control", proposal(step("a", { title: "Etapa\u202E" }))],
    ["no criterion", proposal(step("a", { goalCriterionIds: [] }))],
    ["shell", proposal(step("a", { criteria: [{ ...check, executable: "pwsh" }] }))],
    ["path traversal", proposal(step("a", { permissions: writes(write("core", "../ui")) }))],
    ["absolute path", proposal(step("a", { permissions: writes(write("core", "C:/fora")) }))],
    ["Area and folder", proposal(step("a", { permissions: writes(write("core", ".", "dir-1")) }))],
    ["write without a target", proposal(step("a", { permissions: { create: true, edit: false, targets: [] } }))],
    ["target without a write", proposal(step("a", { permissions: { create: false, edit: false, targets: [write("core")] } }))],
    ["no ceiling", proposal({ ...step("a"), limits: { maxTokens: 1, maxAttempts: 1 } })],
    ["secret in the summary", { ...proposal(step("a")), summary: `ghp_${"a".repeat(30)}` }]
  ])("refuses %s", (_name, value) => {
    expect(() => parseGoalPlanProposal(value)).toThrow(status(400));
  });

  it("does not repeat received values in the error", () => {
    expect(() => parseGoalPlanProposal(proposal({ ...step("a"), priority: "segredo-123" }))).toThrow(/^(?!.*segredo-123).*steps\.0\.priority/);
  });
});

describe("goal plan graph", () => {
  it("orders by dependency and priority and groups what could run together", () => {
    const analysis = analyze([
      step("end", { dependsOn: ["left", "right"] }), step("left", { dependsOn: ["start"] }),
      step("right", { dependsOn: ["start"], priority: "high" }), step("start")
    ]);
    expect(analysis).toMatchObject({ issues: [], order: ["start", "right", "left", "end"], parallelGroups: [["start"], ["right", "left"], ["end"]],
      longestPathMinutes: 90, serialMinutes: 120 });
  });

  it("points only at the steps of the cycle", () => {
    const analysis = analyze([step("first"), step("a", { dependsOn: ["first", "b"] }), step("b", { dependsOn: ["a"] }), step("after", { dependsOn: ["b"] })]);
    expect(analysis.issues).toMatchObject([{ code: "cycle", stepIds: ["a", "b"] }]);
    expect(analysis).toMatchObject({ order: [], parallelGroups: [], longestPathMinutes: null });
    expect(codes([step("a", { dependsOn: ["a"] })])).toEqual(["error:cycle"]);
  });

  it("reports unknown and redundant dependencies", () => {
    expect(codes([step("a", { dependsOn: ["x"] })])).toEqual(["error:unknown_dependency"]);
    expect(codes([step("a"), step("b", { dependsOn: ["a"] }), step("c", { dependsOn: ["a", "b"] })])).toEqual(["warning:redundant_dependency"]);
  });
});

describe("goal plan coverage and redundancy", () => {
  it("requires every goal criterion and refuses unknown ones", () => {
    const analysis = analyze([step("a", { goalCriterionIds: ["tests"] })]);
    expect(analysis.issues).toMatchObject([{ code: "uncovered_criterion", severity: "error", message: expect.stringContaining("review") }]);
    expect(codes([step("a", { goalCriterionIds: ["tests", "review", "x"] })])).toEqual(["error:unknown_criterion"]);
  });

  it("finds repeated work, titles and checks", () => {
    expect(codes([step("a"), step("b", { instructions: "  FAZER   a " })])).toEqual(["error:duplicate_step"]);
    expect(codes([step("a"), step("b", { instructions: "Fazer a", areaIds: ["ui"] })])).toEqual([]);
    expect(codes([step("a"), step("b", { title: "etapa A" })])).toEqual(["warning:repeated_title"]);
    expect(codes([step("a", { criteria: [{ ...check, id: "again" }] })])).toEqual(["warning:repeated_criterion"]);
    expect(codes([step("a", { permissions: writes(write("core"), write("core", "x")) })])).toEqual(["warning:redundant_target"]);
  });
});

describe("goal plan scope and policy", () => {
  it.each<[string, Partial<GoalStepDefinition>, string]>([
    ["another project", { projectId: "other" }, "error:project_scope"],
    ["missing Area", { areaIds: [] }, "error:area_scope"],
    ["write outside its Areas", { permissions: writes(write("ui")) }, "error:write_scope"],
    ["folder outside its Areas", { permissions: writes(write(null, "docs")) }, "error:write_scope"],
    ["sensitive file", { permissions: writes(write("core", ".env")) }, "error:sensitive_path"],
    ["criterion folder", { criteria: [{ ...check, id: "own", directoryId: "dir-9" }] }, "error:criterion_scope"],
    ["secret", { instructions: `Use ghp_${"a".repeat(30)}` }, "error:secret"],
    ["provider not allowed", { suggested: { provider: "other", model: null } }, "error:provider"],
    ["unknown model", { suggested: { provider: "sample-agent", model: "huge" } }, "error:model"],
    ["estimate above its ceiling", { estimates: { tokens: 101, durationMinutes: null } }, "error:estimate"]
  ])("refuses %s", (_name, change, expected) => {
    expect(codes([step("a", change)])).toEqual([expected]);
  });

  it("refuses an Area outside the goal or no longer available", () => {
    expect(codes([step("a")], context(), planning({ areaIds: ["ui"] }))).toEqual(["error:area_scope"]);
    const references = { ...context().references, areas: [{ ...area("core", "src/core"), state: "archived" as const }] };
    expect(codes([step("a")], context({ references }))).toEqual(["error:area_scope"]);
  });

  it("warns when the model cannot be checked", () => {
    expect(codes([step("a", { suggested: { provider: "sample-agent", model: "small" } })])).toEqual([]);
    expect(codes([step("a", { suggested: { provider: "sample-agent", model: "small" } })], context({ models: {} }))).toEqual(["warning:model"]);
  });

  it("applies the effective policy and refuses when it is missing", () => {
    const given = (change: Partial<EffectiveAutonomy>) => context({ autonomy: [{ areaId: "core", policy: policy(change) }] });
    const editing = [step("a", { permissions: writes(write("core", "lib")) })];
    expect(codes(editing, given({}))).toEqual([]);
    expect(codes(editing, given({ rules: { read: "allow", create: "allow", edit: "deny" } }))).toEqual(["error:policy_denied"]);
    expect(codes(editing, given({ paths: [{ path: "Lib", access: "read-only" }] }))).toEqual(["error:policy_denied"]);
    expect(codes(editing, given({ paths: [{ path: "lib/fixed", access: "deny" }] }))).toEqual(["warning:policy_partial"]);
    expect(codes([step("a")], given({ rules: { read: "deny", create: "deny", edit: "deny" } }))).toEqual(["error:policy_denied"]);
    expect(codes([step("a")], context({ autonomy: [] }))).toEqual(["error:policy_denied"]);
  });

  it("offers the policy of each Area when the goal covers the whole project", () => {
    const store = { getAutonomy: () => null, getAreaAutonomy: () => null, getArea: () => ({ projectId: "project-1", path: "src" }) };
    const found = (areaIds: string[], all: string[]) => goalPlanAutonomy(store, { projectId: "project-1", areaIds, autonomyProfile: "automatic" }, all).map(({ areaId }) => areaId);
    expect(found([], ["core", "ui"])).toEqual([null, "core", "ui"]);
    expect(found(["core"], ["core", "ui"])).toEqual(["core"]);
    expect(found([], [])).toEqual([null]);
  });
});

describe("goal plan write conflicts", () => {
  const pair = (left: GoalWriteTarget, right: GoalWriteTarget, dependsOn: string[] = []) => {
    const one = (id: string, target: GoalWriteTarget, needs: string[]) =>
      step(id, { areaIds: target.areaId === null ? [] : [target.areaId], permissions: writes(target), dependsOn: needs });
    return [one("a", left, []), one("b", right, dependsOn)];
  };
  const whole = planning({ areaIds: [] });

  it.each<[string, GoalWriteTarget, GoalWriteTarget, boolean]>([
    ["same Area", write("core"), write("core"), true],
    ["nested paths", write("core", "a"), write("core", "a/b"), true],
    ["another spelling", write("core", "A/b"), write("core", "a/B"), true],
    ["Area inside a folder", write("core"), write(null, "src"), true],
    ["primary folder by id", write(null, "docs"), write(null, "docs", "dir-1"), true],
    ["sibling with the same prefix", write("core", "a"), write("core", "ab"), false],
    ["different Areas", write("core"), write("ui"), false],
    ["different folders", write(null), write(null, ".", "dir-2"), false]
  ])("compares independent steps: %s", (_name, left, right, conflicting) => {
    expect(codes(pair(left, right), context(), whole)).toEqual(conflicting ? ["error:write_conflict"] : []);
  });

  it("accepts the same place when one step depends on the other, even indirectly", () => {
    expect(codes(pair(write("core"), write("core"), ["a"]))).toEqual([]);
    const [a, b] = pair(write("core"), write("core"), ["middle"]);
    expect(codes([a!, step("middle", { dependsOn: ["a"] }), b!])).toEqual([]);
  });

  it("uses the physical location to find aliases", () => {
    const resolveScope = (target: GoalWriteTarget) => ({ targets: [{ path: `/${target.areaId}`, ids: ["same-folder"] }] });
    expect(codes(pair(write("core"), write("ui")), context({ resolveScope }))).toEqual(["error:write_conflict"]);
  });
});

describe("goal plan limits", () => {
  const limited = (change: Partial<GoalStepDefinition["limits"]>) => ({ limits: { maxTokens: 100, maxDurationMinutes: 30, maxAttempts: 2, ...change } });

  it("keeps the ceilings of the steps inside what is left of the goal", () => {
    const goal = planning();
    const spent = { ...goal, usage: { ...goal.usage, tokens: 901, attempts: 9 } };
    expect(codes([step("a")], context(), spent)).toEqual(["error:token_limit", "error:attempt_limit"]);
    expect(codes([step("a", limited({ maxTokens: 1_000, maxAttempts: 10 }))])).toEqual([]);
  });

  it("compares the time ceilings with the deadline", () => {
    expect(codes([step("a", limited({ maxDurationMinutes: 121 }))])).toEqual(["error:time_limit"]);
    const long = limited({ maxDurationMinutes: 70 });
    expect(codes([step("a", long), step("b", long)])).toEqual(["warning:serial_time"]);
    expect(codes([step("a", long), step("b", { ...long, dependsOn: ["a"] })])).toEqual(["error:time_limit"]);
  });
});

describe("goal plan versions", () => {
  const goal = planning();
  const first = () => createGoalPlan(goal, proposal(step("a"), step("b", { dependsOn: ["a"] })), "planner", context()).plan;
  const withStatus = (plan: GoalPlan, ...statuses: GoalStepStatus[]): GoalPlan =>
    ({ ...plan, steps: plan.steps.map((item, index) => ({ ...item, status: statuses[index]! })) });

  it("only accepts a plan while the goal is being planned and has room left", () => {
    const create = (value: Goal, given = context()) => () => createGoalPlan(value, proposal(step("a")), "planner", given);
    expect(create({ ...goal, status: "running" })).toThrow(status(409));
    expect(create(goal, context({ now: new Date("2026-01-11T00:00:00.000Z") }))).toThrow(status(409));
    expect(create({ ...goal, usage: { ...goal.usage, stepsWithoutProgress: 2 } })).not.toThrow();
  });

  it("refuses with the reasons and returns warnings", () => {
    expect(() => createGoalPlan(goal, proposal(step("a", { dependsOn: ["x"] })), "planner", context())).toThrow(status(400));
    const { analysis } = createGoalPlan(goal, proposal(step("a"), step("b", { title: "Etapa a" })), "operator", context());
    expect(analysis.issues).toMatchObject([{ code: "repeated_title", severity: "warning" }]);
  });

  it("creates the next version without touching the previous one", () => {
    const plan = first();
    const next = reviseGoalPlan(plan, goal, proposal(step("a")), 1, "operator", context()).plan;
    expect(next).toMatchObject({ version: 2, origin: "operator" });
    expect(plan).toEqual(first());
    expect(() => reviseGoalPlan(next, goal, proposal(step("a")), 1, "operator", context())).toThrow(status(409));
  });

  it("keeps completed steps and restarts the others", () => {
    const plan = withStatus(first(), "completed", "failed");
    const revise = (...steps: GoalStepDefinition[]) => reviseGoalPlan(plan, goal, proposal(...steps), 1, "planner", context());
    expect(revise(step("a"), step("b", { dependsOn: ["a"] })).plan.steps.map((item) => item.status)).toEqual(["completed", "pending"]);
    expect(() => revise(step("b"))).toThrow(status(409));
    expect(() => revise(step("a", { instructions: "Outra coisa" }))).toThrow(status(409));
  });

  it("restarts everything after the goal definition changed", () => {
    const plan = withStatus(first(), "completed", "pending");
    const { steps, goalDefinitionVersion } = reviseGoalPlan(plan, { ...goal, definitionVersion: 2 }, proposal(step("a")), 1, "planner", context()).plan;
    expect(steps.map((item) => item.status)).toEqual(["pending"]);
    expect(goalDefinitionVersion).toBe(2);
  });

  it("does not replace a plan in progress or of another goal", () => {
    const revise = (plan: GoalPlan) => () => reviseGoalPlan(plan, goal, proposal(step("a")), 1, "planner", context());
    expect(revise(withStatus(first(), "running", "pending"))).toThrow(status(409));
    expect(revise({ ...first(), goalId: "goal-2" })).toThrow(status(409));
  });

  it("refuses inconsistent records", () => {
    const plan = first();
    expect(() => restoreGoalPlan(withStatus(plan, "pending", "running"))).toThrow("dependências");
    expect(() => restoreGoalPlan({ ...plan, steps: plan.steps.slice(1) })).toThrow("dependências");
    expect(() => restoreGoalPlan({ ...plan, schemaVersion: 2 })).toThrow("inválido");
  });
});
