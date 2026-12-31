import { describe, expect, it } from "vitest";
import { assertGoalReferences, createGoal, parseGoalChecks, parseGoalDefinition, parseGoalTransition, restoreGoal, updateGoalDefinition } from "../src/core/goal.js";
import { goalLimitReached, goalTransitions, isTerminalGoalStatus, transitionGoal } from "../src/core/goal-state.js";
import { goalStatuses, type Goal, type GoalActor, type GoalCriterionCheck, type GoalReferences, type GoalStatus } from "../src/core/goal-types.js";

const start = new Date("2026-01-10T12:00:00.000Z");
const later = (minutes: number) => new Date(start.getTime() + minutes * 60_000);
const limits = { deadline: "2026-01-11T09:00:00-03:00", maxTokens: 1_000, maxAttempts: 5, maxStepsWithoutProgress: 2 };
const testsPass = { id: "tests", description: "Testes passam", kind: "command", directoryId: null, executable: "npm", args: ["run", "check"], expectedExitCode: 0 };
const input = {
  title: " Meta ", objective: "Primeira linha\nSegunda linha",
  criteria: [
    testsPass,
    { id: "guide", description: "Guia criado", kind: "file", directoryId: "dir-1", path: "docs/guia.md", expectation: "exists" },
    { id: "review", description: "Revisão final", kind: "operator_review" }
  ],
  projectId: "project-1", areaIds: ["area-1"], priority: "high", limits,
  allowedProviders: ["sample-agent"], routingStrategy: "balanced", autonomyProfile: "supervised"
};
const draft = () => createGoal(input, { id: "goal-1", now: start }).goal;
const move = (goal: Goal, to: GoalStatus, actor: GoalActor, now: Date, checks?: GoalCriterionCheck[]) =>
  transitionGoal(goal, { to, actor, expectedRevision: goal.revision, reason: "motivo", ...(checks ? { checks } : {}) }, now).goal;
function ready() {
  const waiting = move(move(draft(), "planning", "operator", later(1)), "waiting_approval", "host", later(2));
  return move(waiting, "ready", "operator", later(3));
}
const running = () => move(ready(), "running", "host", later(4));
const observed = (at = later(5)): GoalCriterionCheck[] => {
  const base = { definitionVersion: 1, checkedAt: at.toISOString() };
  return [
    { ...base, criterionId: "tests", kind: "command", exitCode: 0 },
    { ...base, criterionId: "guide", kind: "file", exists: true },
    { ...base, criterionId: "review", kind: "operator_review", accepted: true }
  ];
};
const status = (statusCode: number) => expect.objectContaining({ statusCode });

describe("goal definition", () => {
  it("normalizes the input and always requires approval to publish", () => {
    const { goal, event } = createGoal(input, { id: "goal-1", now: start });
    expect(goal).toMatchObject({ status: "draft", revision: 1, definitionVersion: 1 });
    expect(goal.definition).toMatchObject({ title: "Meta", limits: { deadline: "2026-01-11T12:00:00.000Z" },
      outbound: { commit: "external_approval", push: "external_approval", pull_request: "external_approval" } });
    expect(event).toMatchObject({ from: null, to: "draft", actor: "operator" });
  });

  it.each(["deadline", "maxTokens", "maxAttempts", "maxStepsWithoutProgress"])("requires the limit %s", (key) => {
    expect(() => parseGoalDefinition({ ...input, limits: { ...limits, [key]: undefined } }, start)).toThrow(`limits.${key}`);
  });

  it.each<[string, unknown]>([
    ["null", null], ["array", []], ["text", "meta"],
    ["unknown field", { ...input, status: "completed" }],
    ["blank title", { ...input, title: "  " }],
    ["bidi control", { ...input, title: "Meta\u202E" }],
    ["no criteria", { ...input, criteria: [] }],
    ["criterion in prose", { ...input, criteria: ["ficar bom"] }],
    ["repeated criterion", { ...input, criteria: [testsPass, testsPass] }],
    ["shell", { ...input, criteria: [{ ...testsPass, executable: "powershell.exe" }] }],
    ["git", { ...input, criteria: [{ ...testsPass, executable: "git", args: ["push"] }] }],
    ["command line as executable", { ...input, criteria: [{ ...testsPass, executable: "npm test && del" }] }],
    ["path traversal", { ...input, criteria: [{ id: "a", description: "a", kind: "file", directoryId: null, path: "../fora", expectation: "exists" }] }],
    ["repeated Area", { ...input, areaIds: ["a", "a"] }],
    ["no provider", { ...input, allowedProviders: [] }],
    ["automatic provider", { ...input, allowedProviders: ["auto"] }],
    ["unknown strategy", { ...input, routingStrategy: "best" }],
    ["unknown profile", { ...input, autonomyProfile: "full" }],
    ["push without approval", { ...input, outbound: { commit: "external_approval", push: "allow", pull_request: "external_approval" } }],
    ["infinite tokens", { ...input, limits: { ...limits, maxTokens: Infinity } }],
    ["numeric text", { ...input, limits: { ...limits, maxAttempts: "5" } }],
    ["fraction", { ...input, limits: { ...limits, maxStepsWithoutProgress: 1.5 } }],
    ["deadline without zone", { ...input, limits: { ...limits, deadline: "2026-01-11T12:00:00" } }],
    ["past deadline", { ...input, limits: { ...limits, deadline: start.toISOString() } }]
  ])("refuses %s", (_name, value) => {
    expect(() => parseGoalDefinition(value, start)).toThrow(status(400));
  });

  it("does not repeat received values in the error", () => {
    expect(() => parseGoalDefinition({ ...input, priority: "segredo-123" }, start)).toThrow(/^(?!.*segredo-123).*priority/);
  });

  it("checks the project, Areas, folders and providers", () => {
    const { definition } = draft();
    const area = { id: "area-1", projectId: "project-1", directoryId: "dir-1", name: "A", path: "src", state: "active" as const };
    const references: GoalReferences = { project: { id: "project-1", directoryIds: ["dir-1"] }, areas: [area], providers: ["sample-agent"] };
    expect(() => assertGoalReferences(definition, references)).not.toThrow();
    expect(() => assertGoalReferences(definition, { ...references, project: null })).toThrow(status(404));
    expect(() => assertGoalReferences(definition, { ...references, areas: [{ ...area, projectId: "other" }] })).toThrow(status(400));
    expect(() => assertGoalReferences(definition, { ...references, areas: [{ ...area, state: "archived" }] })).toThrow(status(409));
    expect(() => assertGoalReferences(definition, { ...references, project: { id: "project-1", directoryIds: [] } })).toThrow(status(400));
    expect(() => assertGoalReferences(definition, { ...references, providers: [] })).toThrow(status(400));
  });
});

describe("goal states", () => {
  it("refuses every transition outside the table", () => {
    for (const from of goalStatuses) for (const to of goalStatuses) {
      if (goalTransitions[from].includes(to)) continue;
      for (const actor of ["operator", "host"] as const) {
        expect(() => move({ ...draft(), status: from }, to, actor, later(1)), `${from} -> ${to}`).toThrow(status(409));
      }
    }
    expect(goalStatuses.filter(isTerminalGoalStatus)).toEqual(["completed", "failed", "cancelled", "expired"]);
    expect(goalStatuses.filter((from) => goalTransitions[from].includes("completed"))).toEqual(["running"]);
  });

  it("completes only with every criterion observed during the current run", () => {
    const goal = running();
    const done = move(goal, "completed", "host", later(6), observed());
    expect(done).toMatchObject({ status: "completed", completion: { completedAt: later(6).toISOString() } });
    expect(goal.status).toBe("running");
    const [tests, guide, review] = observed() as [GoalCriterionCheck, GoalCriterionCheck, GoalCriterionCheck];
    const refused: GoalCriterionCheck[][] = [
      [], [tests, guide],
      [{ criterionId: "tests", definitionVersion: 1, checkedAt: later(5).toISOString(), kind: "command", exitCode: null }, guide, review],
      [{ criterionId: "tests", definitionVersion: 1, checkedAt: later(5).toISOString(), kind: "operator_review", accepted: true }, guide, review],
      [tests, guide, review, tests],
      [{ ...tests, definitionVersion: 2 }, guide, review],
      observed(later(3)), observed(later(7))
    ];
    for (const checks of refused) expect(() => move(goal, "completed", "host", later(6), checks)).toThrow(status(409));
  });

  it("does not accept the word of an agent or of the API", () => {
    expect(() => move(running(), "completed", "agent" as GoalActor, later(6), observed())).toThrow(status(403));
    expect(() => move(running(), "completed", "operator", later(6), observed())).toThrow(status(403));
    expect(() => parseGoalTransition({ to: "completed", expectedRevision: 1 })).toThrow(status(400));
    expect(() => parseGoalTransition({ to: "ready", expectedRevision: 1, actor: "host" })).toThrow(status(400));
    expect(() => parseGoalChecks([{ ...observed()[0], passed: true }])).toThrow(status(400));
    expect(parseGoalTransition({ to: "paused", expectedRevision: 2 })).toEqual({ to: "paused", expectedRevision: 2, reason: null });
  });

  it("only the operator approves, and a stale revision is refused", () => {
    const waiting = move(move(draft(), "planning", "operator", later(1)), "waiting_approval", "host", later(2));
    expect(() => move(waiting, "ready", "host", later(3))).toThrow(status(403));
    expect(() => transitionGoal(waiting, { to: "ready", actor: "operator", expectedRevision: 1, reason: null }, later(3))).toThrow(status(409));
    const blocked = move(move(draft(), "planning", "operator", later(1)), "blocked", "host", later(2));
    expect(() => move(blocked, "ready", "operator", later(3))).toThrow("aprovada");
  });

  it("drops the approval when the definition is edited", () => {
    const goal = ready();
    expect(() => updateGoalDefinition(goal, input, goal.revision, later(4))).toThrow(status(409));
    const reopened = move(goal, "draft", "operator", later(4));
    const edited = updateGoalDefinition(reopened, { ...input, title: "Outra" }, reopened.revision, later(5)).goal;
    expect(edited).toMatchObject({ status: "draft", definitionVersion: 2, approval: null });
    expect(() => updateGoalDefinition(reopened, { ...input, projectId: "other" }, reopened.revision, later(5))).toThrow(status(409));
  });

  it("enforces the limits before running", () => {
    const goal = ready();
    const usage = (patch: Partial<Goal["usage"]>): Goal => ({ ...goal, usage: { ...goal.usage, ...patch } });
    for (const [blocked, limit] of [[usage({ tokens: 1_000 }), "tokens"], [usage({ attempts: 5 }), "attempts"], [usage({ stepsWithoutProgress: 2 }), "no_progress"]] as const) {
      expect(goalLimitReached(blocked, later(4))).toBe(limit);
      expect(() => move(blocked, "running", "host", later(4))).toThrow(status(409));
    }
  });

  it("expires only after the deadline, which also prevents completion", () => {
    const deadline = new Date("2026-01-11T12:00:00.000Z");
    expect(() => move(running(), "expired", "host", later(5))).toThrow(status(409));
    expect(() => move(running(), "completed", "host", deadline, observed())).toThrow(status(409));
    expect(move(running(), "expired", "host", deadline).status).toBe("expired");
  });

  it("requires a reason when the host stops the goal", () => {
    const goal = running();
    for (const to of ["paused", "blocked", "failed"] as const) {
      expect(() => transitionGoal(goal, { to, actor: "host", expectedRevision: goal.revision, reason: " " }, later(5))).toThrow(status(400));
    }
  });
});

describe("stored goals", () => {
  it("restores valid records, even after the deadline", () => {
    for (const goal of [draft(), ready(), move(running(), "completed", "host", later(6), observed())]) {
      expect(restoreGoal(JSON.parse(JSON.stringify(goal)))).toEqual(goal);
    }
  });

  it("refuses other versions and states without proof", () => {
    const done = move(running(), "completed", "host", later(6), observed());
    for (const record of [
      { ...draft(), schemaVersion: 2 }, { ...draft(), status: "running" }, { ...running(), status: "completed" },
      { ...done, completion: { ...done.completion, checks: [] } }, { ...done, status: "running" }
    ]) expect(() => restoreGoal(record)).toThrow("Registro de meta");
  });
});
