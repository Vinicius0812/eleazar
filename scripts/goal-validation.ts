import { randomUUID } from "node:crypto";
import { lstat, mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";
import { performance } from "node:perf_hooks";
import { isDeepStrictEqual } from "node:util";

import { LocalGoalControls } from "../src/control-room/goal-controls.js";
import { GoalExecutor } from "../src/control-room/goal-executor.js";
import { LocalGoalPlanService } from "../src/control-room/goal-plans.js";
import { LocalGoalVerifier } from "../src/control-room/goal-verifier.js";
import { LocalGoalService } from "../src/control-room/goals.js";
import { ProjectAreas } from "../src/control-room/project-areas.js";
import { ControlRoomService } from "../src/core/control-room-service.js";
import type { GoalPlanView } from "../src/core/goal-plan-types.js";
import type { Goal } from "../src/core/goal-types.js";
import { currentSchemaVersion, schemaVersion } from "../src/persistence/control-room-migrations.js";
import { SqliteControlRoomStore } from "../src/persistence/sqlite-control-room-store.js";
import { changedTables, copyStable, integrityOf, isInside, open, same, sourceDigest, tableDigests, ValidationError, type Digests } from "./consumption-validation.js";

const databaseName = "control-room.sqlite";
const oldestVersion = 6;
/** Tables by the version that creates them. Version 11 only changes the number. */
const createdTables: ReadonlyArray<readonly [version: number, names: readonly string[]]> = [
  [7, ["goals", "goal_versions", "goal_areas", "goal_events", "goal_reservations"]], [8, ["goal_plans", "goal_plan_decisions"]],
  [9, ["goal_runs", "goal_step_attempts", "goal_run_events"]], [10, ["goal_reviews"]], [12, ["goal_worktrees"]],
  [13, ["goal_approvals", "goal_approval_decisions"]], [14, ["goal_actions"]],
  [15, ["goal_checkpoints", "goal_send_phases", "goal_worktree_states"]]
];
/** Tables a version still lacks. */
const missingTables = (from: number) => createdTables.flatMap(([version, names]) => version > from ? names : []).sort();
const goalTableNames = missingTables(oldestVersion);
const syntheticTables = new Set(["projects", "project_directories", "project_areas"]);
/** Not a real provider: the rehearsal never loads an adapter. */
const provider = "ensaio-local";
export const goalValidationPrefix = "eleazar-ensaio-metas-";
const everyAction = { after: 0, limit: 500, decision: null, attemptId: null };

export interface GoalValidationOptions {
  /** Data folder with the real database. Its files are only read, as bytes: SQLite never opens them. */
  source: string;
  /** Where the disposable folder is created. The system one by default. */
  temporary?: string;
  /** Checked between steps, so an interruption still removes the copy. */
  signal?: AbortSignal;
}
/** Only numbers and fixed names: nothing read from the database, no path and no id. */
export interface GoalValidationReport {
  formatVersion: 1;
  ok: boolean;
  checks: Record<string, boolean>;
  metrics: Record<string, number>;
  timesMs: Record<string, number>;
}

/**
 * Migrates a copy of an older database (version 6 or later) to the current one, reads the goals it already had, exercises
 * synthetic goals, plans and a simulated execution in it, with a restart and a recovery, and removes the copy, also after a failure.
 */
export async function validateGoals({ source, temporary = tmpdir(), signal }: GoalValidationOptions): Promise<GoalValidationReport> {
  const directory = resolve(source);
  const live = join(directory, databaseName);
  if (!(await lstat(live).catch(() => null))?.isFile()) throw new ValidationError("source_missing", "A pasta informada não tem um banco do Control Room.");
  const base = await realpath(temporary);
  if (isInside(await realpath(directory), base)) throw new ValidationError("temporary_inside_source", "A pasta temporária não pode ficar dentro da pasta de dados.");
  const folder = await mkdtemp(join(base, goalValidationPrefix));
  try { return await rehearse(live, folder, signal); }
  finally {
    await rm(folder, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }).catch(() => {
      throw new ValidationError("cleanup_failed", `A cópia temporária não pôde ser removida e contém dados privados. Apague a pasta ${basename(folder)} do diretório temporário.`);
    });
  }
}

async function rehearse(live: string, folder: string, signal?: AbortSignal): Promise<GoalValidationReport> {
  const timesMs: Record<string, number> = {};
  const timed = async <T>(name: string, run: () => T | Promise<T>): Promise<T> => {
    // Lets a pending Ctrl+C be delivered before the next synchronous step.
    await new Promise<void>((next) => { setImmediate(next); });
    if (signal?.aborted) throw new ValidationError("cancelled", "Ensaio interrompido.");
    const begin = performance.now();
    try { return await run(); } finally { timesMs[name] = Math.round((performance.now() - begin) * 10) / 10; }
  };
  const copy = join(folder, databaseName);
  const before = await timed("copySource", () => copyStable(live, copy));
  // The first opening applies the copied WAL, so what follows also covers the last changes.
  const initial = await timed("inspect", () => open(copy, (db) => {
    const version = schemaVersion(db);
    if (version < oldestVersion || version >= currentSchemaVersion) {
      throw new ValidationError("schema_unexpected", `Este ensaio exige um banco nas versões ${oldestVersion} a ${currentSchemaVersion - 1}; o copiado está na versão ${version}.`);
    }
    return { version, integrity: integrityOf(db), tables: tableDigests(db) };
  }));
  if (!initial.integrity.ok) throw new ValidationError("source_corrupt", "O banco copiado falhou na verificação de integridade.");

  // Only the constructor: it migrates the schema. The recovery that closes running tasks belongs to the host.
  await timed("schemaMigration", () => new SqliteControlRoomStore(copy).close());
  const shape = new Map([...initial.tables].map(([name, { columns }]) => [name, columns]));
  const migrated = open(copy, (db) => ({ version: schemaVersion(db), integrity: integrityOf(db), known: tableDigests(db, shape), tables: tableDigests(db) }));
  const created = [...migrated.tables].filter(([name]) => !initial.tables.has(name));
  const existing = await timed("readExistingGoals", () => readExistingGoals(copy));

  const exercise = await timed("syntheticGoals", () => exerciseGoals(copy, folder));
  const final = await timed("checkCopy", () => open(copy, (db) => ({ version: schemaVersion(db), integrity: integrityOf(db), tables: tableDigests(db) })));
  const { baseline, planned } = exercise;
  const changed = changedTables(baseline, final.tables);
  const changedByPlans = changedTables(baseline, planned);
  /** An older database may already have goals, so only what was added counts. */
  const added = (from: Digests, to: Digests, name: string) => (to.get(name)?.rows ?? 0) - (from.get(name)?.rows ?? 0);

  const checks = {
    sourceUnchanged: same(before, await timed("checkSource", () => sourceDigest(live))),
    schemaMigrated: migrated.version === currentSchemaVersion && final.version === currentSchemaVersion,
    onlyGoalTablesCreated: isDeepStrictEqual(created.map(([name]) => name).sort(), missingTables(initial.version)) && created.every(([, { rows }]) => rows === 0),
    migrationPreservedTables: changedTables(initial.tables, migrated.known).length === 0,
    existingGoalsReadable: existing !== null && existing === (initial.tables.get("goals")?.rows ?? 0),
    integrity: [migrated.integrity, final.integrity].every(({ ok, foreignKeys }) => ok && foreignKeys <= initial.integrity.foreignKeys),
    syntheticSetupIsolated: changedTables(migrated.tables, baseline).every((name) => syntheticTables.has(name)),
    ...exercise.checks,
    consumptionUntouched: !changed.some((name) => name.startsWith("consumption_")),
    tasksUntouched: !changed.some((name) => /^(?:task|execution|automation|coordination|delegation|conversation)/.test(name)),
    onlyGoalTablesChanged: final.tables.size === baseline.size && changed.every((name) => goalTableNames.includes(name)),
    planningReservedNothing: !changedByPlans.includes("goal_reservations"),
    planningExecutedNothing: !changedByPlans.some((name) => /^goal_(?:review|run|step)/.test(name)),
    onlySyntheticPlans: ["goal_plans", "goal_plan_decisions"].every((name) => added(baseline, planned, name) === 3 && added(planned, final.tables, name) === 5),
    // Three starts of the first goal, with one send, the start that was cut, and the one cut before the send with its resumption.
    onlySyntheticRuns: added(planned, final.tables, "goal_runs") === 6 && added(planned, final.tables, "goal_step_attempts") === 4
      && added(planned, final.tables, "goal_reservations") === 4 && added(planned, final.tables, "goal_reviews") === 2,
    onlySyntheticIsolation: added(baseline, final.tables, "goal_worktrees") === 1 && added(baseline, final.tables, "goal_approvals") === 1
      // The recovery may also have closed what the copied database had pending.
      && added(baseline, final.tables, "goal_approval_decisions") >= 1 && added(baseline, final.tables, "goal_actions") === 3
  };
  return {
    formatVersion: 1, ok: Object.values(checks).every(Boolean), checks, timesMs,
    metrics: {
      databaseBytes: (await lstat(live)).size, walCopied: before.wal === null ? 0 : 1, schemaBefore: initial.version, schemaAfter: final.version,
      tablesBefore: initial.tables.size, tablesAfter: final.tables.size, sourceRows: [...initial.tables.values()].reduce((sum, { rows }) => sum + rows, 0),
      foreignKeyIssuesBefore: initial.integrity.foreignKeys, foreignKeyIssuesAfter: final.integrity.foreignKeys
    }
  };
}

/** How many goals the copy already had, after reading each one with its records. Null when one is not readable. No project folder is visited. */
function readExistingGoals(copy: string): number | null {
  const ids = open(copy, (db) => db.prepare("SELECT id FROM goals").pluck().all() as string[]);
  const store = new SqliteControlRoomStore(copy);
  try {
    return ids.every((id) => {
      const goal = store.goals.getGoal(id);
      store.goals.listGoalEvents(id);
      store.goals.listGoalDefinitions(id);
      for (const { version } of store.goals.listGoalPlans(id)) store.goals.getGoalPlan(id, version);
      store.goals.listGoalPlanDecisions(id);
      store.goalRuns.listGoalRuns(id);
      store.goalRuns.listGoalStepAttempts(id);
      store.goalRuns.listGoalReviews(id);
      store.goalRuns.listGoalApprovals(id);
      store.goalWorktrees.listGoalWorktrees(id);
      store.goalRuns.listGoalCheckpoints(id);
      return goal !== null && store.goalActions.listGoalActions(id, everyAction).items.length === 0;
    }) ? ids.length : null;
  } catch { return null; } finally { store.close(); }
}

/** Each `withGoals` opens and closes the database, so every step after the first one already is a restart. */
async function exerciseGoals(copy: string, folder: string): Promise<{ checks: Record<string, boolean>; baseline: Digests; planned: Digests }> {
  const withGoals = <T>(work: (goals: LocalGoalService, store: SqliteControlRoomStore, service: ControlRoomService) => T): T => {
    const store = new SqliteControlRoomStore(copy);
    try {
      const service = new ControlRoomService(store);
      return work(new LocalGoalService({ store: store.goals, service, providers: () => [provider] }), store, service);
    } finally { store.close(); }
  };
  const project = join(folder, "projeto");
  for (const name of ["area", "removida"]) await mkdir(join(project, name), { recursive: true });
  const [projectId, directoryId] = [randomUUID(), randomUUID()];
  const [areaId, removedId] = withGoals((_goals, store, service) => {
    const createdAt = new Date().toISOString();
    // Straight to the store: the registration by the service would look at the folders of the real projects.
    store.createProject({ id: projectId, name: "Ensaio sintético", path: project, isolation: "direct", createdAt,
      directories: [{ id: directoryId, name: "Ensaio", path: project, createdAt, isGitRepository: false }] });
    const areas = new ProjectAreas(service);
    return ["area", "removida"].map((name) => areas.create(projectId, directoryId, name, name).id) as [string, string];
  });
  await rm(join(project, "removida"), { recursive: true, force: true });
  const baseline = open(copy, (db) => tableDigests(db));

  const definition = {
    title: "Meta sintética", objective: "Conferir o cadastro de metas em uma cópia isolada.", projectId, areaIds: [areaId], priority: "normal",
    criteria: [
      { id: "arquivo", description: "Resultado criado", kind: "file", directoryId, path: "area/resultado.md", expectation: "exists" },
      { id: "revisao", description: "Conferido pelo operador", kind: "operator_review" }
    ],
    limits: { deadline: new Date(Date.now() + 86_400_000).toISOString(), maxTokens: 1_000, maxAttempts: 2, maxStepsWithoutProgress: 1 },
    allowedProviders: [provider], routingStrategy: "balanced", autonomyProfile: "supervised"
  };
  const validation = withGoals((goals) => goals.validate(definition));
  const validationWroteNothing = changedTables(baseline, open(copy, (db) => tableDigests(db))).length === 0;
  const referencesRefused = withGoals((goals) => [
    refused(() => goals.create({ ...definition, projectId: randomUUID() }), 404), refused(() => goals.create({ ...definition, areaIds: [randomUUID()] }), 400),
    refused(() => goals.create({ ...definition, areaIds: [removedId] }), 409), refused(() => goals.create({ ...definition, allowedProviders: ["ausente"] }), 400),
    goals.list({ projectId, limit: 10 }).length === 0
  ].every(Boolean));

  const draft = withGoals((goals) => goals.create(definition));
  const edited = withGoals((goals) => goals.update(draft.id, { ...definition, title: "Meta sintética editada" }, draft.revision));
  const staleRefused = withGoals((goals) => refused(() => goals.update(draft.id, definition, draft.revision), 409) && refused(() => goals.cancel(draft.id, draft.revision), 409));
  const survived = withGoals((goals) => isDeepStrictEqual(goals.get(draft.id), edited) && goals.list({ projectId, limit: 10 }).length === 1);
  const cancelled = withGoals((goals) => goals.cancel(draft.id, edited.revision, "Fim do ensaio"));
  const archived = withGoals((goals) => goals.archive(draft.id, cancelled.revision));
  const [details, history, visible, stored] = withGoals((goals) => [goals.details(draft.id), goals.history(draft.id),
    goals.list({ projectId, limit: 10 }), goals.list({ projectId, archived: true, limit: 10 })] as const);

  // Plans, by hand and without a planner: no provider exists here to be called.
  const withPlans = <T>(work: (plans: LocalGoalPlanService, goals: LocalGoalService) => T, now?: () => Date): T => withGoals((_goals, store, service) => {
    const providers = () => [provider];
    const goals = new LocalGoalService({ store: store.goals, service, providers, ...(now ? { now } : {}) });
    return work(new LocalGoalPlanService({ goals, store: store.goals, service, providers, ...(now ? { now } : {}) }), goals);
  });
  const readOnly: object = { create: false, edit: false, targets: [] };
  const planOf = (title: string, permissions = readOnly) => ({ summary: "Plano sintético", steps: [{
    id: "conferir", title, description: "Etapa do ensaio.", instructions: "Somente conferir.", projectId, areaIds: [areaId], dependsOn: [], goalCriterionIds: ["arquivo", "revisao"], criteria: [],
    limits: { maxTokens: 500, maxDurationMinutes: 60, maxAttempts: 1 }, permissions, priority: "normal"
  }] });
  const planned = withPlans((_plans, goals) => goals.create({ ...definition, title: "Plano sintético" }));
  const { id } = planned;
  const save = (goal: Goal, previousVersion: number | null, title: string) =>
    withPlans((plans) => plans.save(id, { expectedRevision: goal.revision, previousVersion, plan: planOf(title) }));
  const decision = ({ goal, record }: GoalPlanView, change: object = {}) =>
    ({ expectedRevision: goal.revision, planVersion: record!.plan.version, definitionVersion: goal.definitionVersion, decision: "approved", ...change });
  const first = save(withPlans((plans) => plans.move(id, "planning", { expectedRevision: planned.revision })), null, "Versão um");
  const stalePlanRefused = withPlans((plans) => [{ planVersion: 2 }, { definitionVersion: 2 }, { expectedRevision: planned.revision }]
    .every((change) => refused(() => plans.decide(id, decision(first, change)), 409)));
  const lateReviewRefused = withPlans((plans) => refused(() => plans.decide(id, decision(first)), 409), () => new Date(Date.parse(definition.limits.deadline) - 1_800_000));
  const rejected = withPlans((plans) => plans.decide(id, decision(first, { decision: "rejected", reason: "Ensaio da rejeição" })));
  const second = save(rejected.goal, 1, "Versão dois");
  const approved = withPlans((plans) => plans.decide(id, decision(second)));
  const approvalSurvivedRestart = approved.goal.status === "ready" && approved.approval?.planVersion === 2 && withPlans((plans) => isDeepStrictEqual(plans.view(id), approved));
  const reopened = withPlans((plans) => plans.move(id, "planning", { expectedRevision: approved.goal.revision, reason: "Ensaio do replanejamento" }));
  const approvalDropped = withPlans((plans) => plans.view(id).approval === null);
  const third = save(reopened, 2, "Versão três");
  const last = withPlans((plans) => plans.decide(id, decision(third)));
  const planHistory = withPlans((plans) => ({ ...plans.history(id), titles: [1, 2, 3].map((version) => plans.get(id, version).plan.steps[0]!.title) }));

  const afterPlans = open(copy, (db) => tableDigests(db));

  // The real executor, verifier and controls. Only the agent is simulated: no process, no network and no consumption record.
  let sends = 0;
  const withExecution = async <T>(work: (parts: { controls: LocalGoalControls; executor: GoalExecutor; plans: LocalGoalPlanService; goals: LocalGoalService; store: SqliteControlRoomStore }) => T | Promise<T>,
    now?: () => Date): Promise<T> => {
    const store = new SqliteControlRoomStore(copy);
    try {
      const service = new ControlRoomService(store);
      const providers = () => [provider];
      const goals = new LocalGoalService({ store: store.goals, service, providers });
      const plans = new LocalGoalPlanService({ goals, store: store.goals, service, providers });
      const verifier = new LocalGoalVerifier({ service, runs: store.goalRuns });
      const executor = new GoalExecutor({ goals: store.goals, runs: store.goalRuns, check: (goal, record, steps) => { plans.assertRunnable(goal, record, steps); }, verifier, ...(now ? { now } : {}),
        dispatcher: {
          prepare: async () => ({ provider, model: null }),
          send: async () => { sends += 1; return { sent: true, ok: true, tokens: 120, durationMs: 5, model: null, executionId: null, failure: null }; }
        } });
      const answers = { answer: (attemptId: string) => ({ attemptId, state: "unavailable" as const, text: null, truncated: false }) };
      const controls = new LocalGoalControls({ goals, plans, store: store.goals, runs: store.goalRuns, executor, verifier, answers });
      try { return await work({ controls, executor, plans, goals, store }); } finally { await executor.closeAll(); }
    } finally { store.close(); }
  };
  const approve = (title: string, permissions?: object): string => {
    const created = withPlans((_plans, goals) => goals.create({ ...definition, title }));
    const saved = withPlans((plans) => plans.save(created.id, { expectedRevision: plans.move(created.id, "planning", { expectedRevision: created.revision }).revision, previousVersion: null, plan: planOf(title, permissions) }));
    withPlans((plans) => plans.decide(created.id, decision(saved)));
    return created.id;
  };
  const request = (goal: Goal, change: object = {}) =>
    ({ requestId: randomUUID(), expectedRevision: goal.revision, planVersion: 1, definitionVersion: goal.definitionVersion, confirmExternal: true, ...change });
  await writeFile(join(project, "area", "resultado.md"), "Conteúdo sintético.\n");
  // What the copied database had open would otherwise be counted below.
  await withExecution(({ executor }) => { executor.recoverInterrupted(); });

  const runId = approve("Execução sintética");
  const answered = await withExecution(async ({ controls, executor, goals }) => {
    const body = request(goals.get(runId));
    controls.start(runId, body);
    await executor.settled(runId);
    // The same request again, as a lost response would make a client do.
    controls.start(runId, body);
    await executor.settled(runId);
    return controls.view(runId);
  });
  const waitedForOperator = answered.goal.status === "paused" && answered.goal.usage.tokens === 120 && answered.attempts.length === 1 && answered.attempts[0]!.state === "verifying"
    && answered.decisions.length === 1 && answered.decisions[0]!.criterionId === "revisao";
  /** Each round is another opening of the database: the decision, and then the start that only verifies. */
  const acceptAndResume = async () => {
    await withExecution(({ controls, goals }) => {
      const { attemptId, source, criterionId } = controls.view(runId).decisions[0]!;
      controls.review(runId, { requestId: randomUUID(), expectedRevision: goals.get(runId).revision, attemptId, source, criterionId, accepted: true });
    });
    return withExecution(async ({ controls, executor, goals }) => {
      controls.resume(runId, request(goals.get(runId), { confirmResume: true }));
      await executor.settled(runId);
      return controls.view(runId);
    });
  };
  const verified = await acceptAndResume();
  const finished = await acceptAndResume();
  const sentOnce = sends === 1;

  // The synthetic definition has no `permissions`, as every goal saved before version 11: a plan that writes is kept, but never starts.
  const legacyId = approve("Escrita legada", { create: true, edit: false, targets: [{ areaId, directoryId: null, path: "." }] });
  const legacyWriteRefused = await withExecution(({ controls, goals }) => {
    const goal = goals.get(legacyId);
    return goal.definition.permissions === undefined && refused(() => controls.start(legacyId, request(goal)), 409) && goals.get(legacyId).status === "ready" && sends === 1;
  });

  const cutId = approve("Queda sintética");
  // Closing the database between the reservation and the answer leaves exactly what a killed host leaves.
  await withExecution(({ goals, plans, store }) => {
    const { requestId, expectedRevision, planVersion, definitionVersion } = request(goals.get(cutId));
    const check: Parameters<typeof store.goalRuns.startGoalRun>[1] = (goal, record, steps) => { plans.assertRunnable(goal, record, steps); };
    const { run } = store.goalRuns.startGoalRun({ id: requestId, goalId: cutId, expectedRevision, planVersion, definitionVersion, now: new Date() }, check);
    const attempt = store.goalRuns.beginGoalStep({ runId: run.id, stepId: "conferir", provider, model: null, expectedRevision: goals.get(cutId).revision, now: new Date() }, check);
    // Records only: no Git, no checkout and no agent.
    const at = new Date().toISOString();
    const context = { goalId: cutId, runId: run.id, attemptId: attempt.id, stepId: "conferir" };
    store.goalWorktrees.recordGoalWorktree({ goalId: cutId, directoryId, path: join(folder, "worktree-sintetica"), branch: "eleazar/meta-sintetica", baseCommit: "0".repeat(40),
      repository: join(folder, "repositorio-sintetico"), identity: "sintetica", sourceDirty: true, createdAt: at });
    store.goalRuns.requestGoalApproval({ ...context, id: randomUUID(), toolCallId: "sintetica", action: "create", path: "resultado.md", planVersion, definitionVersion,
      goalRevision: goals.get(cutId).revision, contentDigest: null, fingerprint: "0".repeat(64), requestedAt: at, expiresAt: new Date(Date.now() + 600_000).toISOString() });
    const action = { ...context, toolCallId: null, action: "create" as const, path: "resultado.md", reason: "Registro do ensaio.", at };
    store.goalActions.recordGoalAction({ ...action, decision: "authorized", code: "policy" });
    store.goalActions.recordGoalAction({ ...action, decision: "refused", code: "out_of_scope", path: null });
    store.goalActions.recordGoalAction({ ...action, decision: "unexpected", code: "observed", action: "unknown" });
  });
  const recovery = await withExecution(({ controls, executor, goals }) => {
    const recovered = executor.recoverInterrupted();
    const view = controls.view(cutId);
    const resumeRefused = refused(() => controls.resume(cutId, request(goals.get(cutId), { confirmResume: true })), 409);
    return { recovered, view, resumeRefused, again: executor.recoverInterrupted() };
  });
  const cut = recovery.view;
  const isolated = await withExecution(({ store }) => ({
    worktrees: store.goalWorktrees.listGoalWorktrees(cutId), approvals: store.goalRuns.listGoalApprovals(cutId), actions: store.goalActions.listGoalActions(cutId, everyAction).items,
    lateRefused: refused(() => { store.goalActions.recordGoalAction({ ...store.goalActions.listGoalActions(cutId, everyAction).items[0]! }); }, 409)
  }));
  const sendsAfterCut = sends;

  // The host died after the reservation and before handing over the prompt: only this case may be sent, and only when asked.
  const unsentId = approve("Queda antes do envio");
  await withExecution(({ goals, plans, store }) => {
    const { requestId, expectedRevision, planVersion, definitionVersion } = request(goals.get(unsentId));
    const check: Parameters<typeof store.goalRuns.startGoalRun>[1] = (goal, record, steps) => { plans.assertRunnable(goal, record, steps); };
    const { run } = store.goalRuns.startGoalRun({ id: requestId, goalId: unsentId, expectedRevision, planVersion, definitionVersion, now: new Date() }, check);
    store.goalRuns.beginGoalStep({ runId: run.id, stepId: "conferir", provider, model: null, expectedRevision: goals.get(unsentId).revision, now: new Date(), tracked: true }, check);
  });
  const unsent = await withExecution(({ controls, executor }) => ({ recovered: executor.recoverInterrupted(), view: controls.view(unsentId) }));
  const sendsAfterUnsent = sends;
  const unsentResumed = await withExecution(async ({ controls, executor, goals }) => {
    controls.resume(unsentId, request(goals.get(unsentId), { confirmResume: true }));
    await executor.settled(unsentId);
    return controls.view(unsentId);
  });

  // Only this goal is started with the later clock: the ones the copied database already had are left alone.
  const overdueId = approve("Prazo vencido");
  const start = ({ controls, goals }: { controls: LocalGoalControls; goals: LocalGoalService }) =>
    refused(() => controls.start(overdueId, request(goals.get(overdueId))), 409) && goals.get(overdueId).status === "expired";
  const overdueRefused = await withExecution(start, () => new Date(Date.parse(definition.limits.deadline) + 60_000)) && await withExecution(start);

  // One statement at a time, over rows that exist: without the trigger it would really change the copy.
  const immutable = open(copy, (db) => ["goal_worktrees", "goal_approvals", "goal_approval_decisions", "goal_actions", "goal_checkpoints"].every((name) =>
    [`UPDATE ${name} SET rowid = rowid`, `DELETE FROM ${name}`].every((sql) => {
      try { db.exec(sql); return false; } catch (error) { return error instanceof Error && error.message.includes("append-only"); }
    })));

  return { baseline, planned: afterPlans, checks: {
    executionWaitedForOperator: waitedForOperator,
    executionSurvivedRestart: verified.goal.status === "paused" && verified.attempts[0]?.state === "completed" && verified.decisions[0]?.attemptId === null,
    executionCompletedByChecks: finished.goal.status === "completed" && finished.goal.usage.attempts === 1
      && isDeepStrictEqual(finished.goal.completion?.checks.map(({ kind }) => kind).sort(), ["file", "operator_review"]),
    executionSentOnce: sentOnce,
    recoveryPausedTheCut: recovery.recovered === 1 && recovery.again === 0 && cut.goal.status === "paused" && cut.run?.status === "paused" && cut.attempts[0]?.state === "interrupted",
    recoveryResentNothing: recovery.resumeRefused && cut.next?.action === "replan" && sendsAfterCut === 1,
    unsentWaitedForOperator: unsent.recovered === 1 && unsent.view.attempts[0]?.state === "not_sent" && unsent.view.goal.usage.attempts === 0 && unsent.view.next?.action === "send" && sendsAfterUnsent === 1,
    unsentResumedOnce: sends === 2 && unsentResumed.goal.usage.attempts === 1 && isDeepStrictEqual(unsentResumed.attempts.map(({ state }) => state), ["not_sent", "verifying"]),
    overdueNeverStarted: overdueRefused,
    checkpointsSurvivedRestart: cut.checkpoint?.moment === "run_ended" && cut.checkpoint.status === "paused" && cut.checkpoint.next?.action === "replan"
      && cut.checkpoint.approvals.pending === 0 && finished.checkpoint?.status === "completed" && finished.checkpoint.next === null,
    legacyWriteRefused,
    isolationSurvivedRestart: isolated.worktrees.length === 1 && isolated.worktrees[0]!.sourceDirty && isolated.worktrees[0]!.branch === "eleazar/meta-sintetica",
    restartClosedApproval: isolated.approvals.length === 1 && isolated.approvals[0]!.outcome === "cancelled",
    auditSurvivedRestart: isDeepStrictEqual(isolated.actions.map(({ sequence, decision: found }) => [sequence, found]), [[1, "authorized"], [2, "refused"], [3, "unexpected"]]),
    lateAuthorizationRefused: isolated.lateRefused,
    newTablesAppendOnly: immutable,
    stalePlanRefused, lateReviewRefused, approvalSurvivedRestart,
    replanningDroppedApproval: approvalDropped && third.approval === null && last.approval?.planVersion === 3,
    approvalStartedNothing: last.goal.status === "ready" && last.goal.usage.attempts === 0 && last.goal.usage.tokens === 0,
    planHistoryComplete: isDeepStrictEqual(planHistory.titles, ["Versão um", "Versão dois", "Versão três"]) && isDeepStrictEqual(planHistory.versions.map(({ version }) => version), [1, 2, 3])
      && isDeepStrictEqual(planHistory.decisions.map((item) => [item.planVersion, item.decision]), [[1, "rejected"], [2, "approved"], [3, "approved"]]),
    validationWroteNothing, referencesRefused, staleRevisionRefused: staleRefused, goalSurvivedRestart: survived,
    policyOnlyRestricts: validation.autonomy.length === 1 && validation.autonomy.every(({ policy }) => policy.rules.create !== "allow" && policy.rules.edit !== "allow"),
    cancelledAndArchived: cancelled.status === "cancelled" && details.archived && isDeepStrictEqual(details.goal, archived) && visible.length === 0 && stored.length === 1,
    historyComplete: isDeepStrictEqual(history.events.map(({ action, revision }) => [action, revision]), [["created", 1], ["defined", 2], ["moved", 3], ["archived", 4]])
      && isDeepStrictEqual(history.definitions.map((item) => item.definition.title), [definition.title, "Meta sintética editada"])
  } };
}

function refused(run: () => unknown, statusCode: number): boolean {
  try { run(); return false; } catch (error) { return error instanceof Error && "statusCode" in error && error.statusCode === statusCode; }
}
