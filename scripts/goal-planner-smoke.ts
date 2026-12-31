import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readdir, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { isDeepStrictEqual } from "node:util";

import { GoalPlanner } from "../src/control-room/goal-planner.js";
import { LocalGoalPlanService } from "../src/control-room/goal-plans.js";
import { LocalGoalService } from "../src/control-room/goals.js";
import type { AgentAdapter } from "../src/core/contracts.js";
import { ControlRoomService } from "../src/core/control-room-service.js";
import { isEconomicalConversationModel } from "../src/core/conversations.js";
import { NotStartedError } from "../src/core/errors.js";
import { ProviderRegistry, type ProviderRegistration } from "../src/core/provider-registry.js";
import { SqliteControlRoomStore } from "../src/persistence/sqlite-control-room-store.js";

export const goalPlannerSmokePrefix = "eleazar-smoke-metas-";

export interface GoalPlannerSmokeOptions {
  registration: ProviderRegistration;
  /** Ends every agent process of this run. False when one may still be alive. */
  endProcesses: () => Promise<boolean>;
  /** Total time or Ctrl+C. */
  signal: AbortSignal;
  timeoutMinutes: number;
  /** Without it, only an announced Haiku is used. */
  model?: string | undefined;
  temporary?: string | undefined;
}
/** Numbers, fixed names and the id of the model. Never the answer, a path, the account or the output of the CLI. */
export interface GoalPlannerSmokeReport {
  formatVersion: 1;
  ok: boolean;
  /** Stable code, or the first check that failed. */
  reason: string | null;
  /** Only texts written by Eleazar. */
  detail: string | null;
  provider: string;
  model: string | null;
  promptsSent: number;
  planVersion: number | null;
  steps: number | null;
  tokens: number | null;
  checks: Record<string, boolean>;
}

class Stop extends Error {
  constructor(readonly reason: string, readonly detail: string | null = null) { super(reason); }
}

/**
 * One planning turn through the goal services of the product, over an empty project and a disposable database. The plan is
 * then approved and the database reopened, to confirm that nothing runs. No executor exists here, and nothing is resent.
 */
export async function smokeGoalPlanner({ registration, endProcesses, signal, timeoutMinutes, model: wanted, temporary = tmpdir() }: GoalPlannerSmokeOptions): Promise<GoalPlannerSmokeReport> {
  const { descriptor, adapter } = registration;
  const { id: provider } = descriptor;
  const checks: Record<string, boolean> = {};
  const report: GoalPlannerSmokeReport = { formatVersion: 1, ok: false, reason: null, detail: null, provider, model: null, promptsSent: 0, planVersion: null, steps: null, tokens: null, checks };
  if (descriptor.transport !== "acp" || !descriptor.supportsToolDenial || !adapter.verify) return { ...report, reason: "not_eligible" };

  const stopped = new Promise<never>((_resolve, reject) => {
    const stop = () => reject(new Stop("interrupted", "O tempo total acabou ou o operador interrompeu."));
    if (signal.aborted) stop(); else signal.addEventListener("abort", stop, { once: true });
  });
  stopped.catch(() => {});
  const orStop = <T>(work: Promise<T>): Promise<T> => Promise.race([work, stopped]);

  const root = await realpath(await mkdtemp(join(await realpath(temporary), goalPlannerSmokePrefix)));
  const project = join(root, "projeto");
  // The empty folder of the turn and the temporary files of the CLI stay inside the disposable folder.
  const names = ["TEMP", "TMP", "TMPDIR"] as const;
  const environment = names.map((name) => [name, process.env[name]] as const);
  const current: { store?: SqliteControlRoomStore; planner?: GoalPlanner } = {};
  try {
    const scratch = join(root, "tmp");
    for (const folder of [project, scratch]) await mkdir(folder);
    for (const name of names) process.env[name] = scratch;

    const counted: AgentAdapter = {
      provider, supportedTasks: adapter.supportedTasks, health: () => adapter.health(), verify: (force) => adapter.verify!(force),
      run: async (request) => {
        const isolated = request.tools === "deny" && (await readdir(request.cwd)).length === 0;
        if (!isolated || signal.aborted || report.promptsSent > 0) throw new NotStartedError("Envio recusado pelo smoke.");
        report.promptsSent += 1;
        checks.toolsDeniedInEmptyFolder = true;
        return adapter.run(request);
      }
    };
    const verification = await orStop(counted.verify!());
    if (!verification.connected || verification.authenticated !== true) throw new Stop("not_authenticated", "Entre na conta pelo próprio CLI antes de repetir.");
    const model = wanted !== undefined ? verification.models.find(({ id }) => id === wanted)
      : verification.models.find(({ id }) => id === "haiku") ?? verification.models.find(isEconomicalConversationModel);
    if (!model) throw new Stop("model_unavailable", "Nenhum modelo adequado foi anunciado. Escolha um com --model.");
    report.model = model.id;

    // No preferences, custom providers or budgets of the everyday Eleazar are read.
    const registry = new ProviderRegistry([{ descriptor, adapter: counted }]);
    const connect = () => {
      const db = new SqliteControlRoomStore(join(root, "smoke.sqlite"));
      current.store = db;
      const service = new ControlRoomService(db);
      const goals = new LocalGoalService({ store: db.goals, service, providers: () => registry.ids() });
      const planner = new GoalPlanner({ goals, store: db.goals, service, registry, consumption: db.consumption, quota: () => null,
        // Planner and agent are fixed, so Automatico is never asked.
        routing: { previewRouting: async () => { throw new Error("O smoke não usa o Automático."); } }, currentPlan: (id) => db.goals.getGoalPlan(id)?.plan ?? null });
      current.planner = planner;
      return { db, service, goals, plans: new LocalGoalPlanService({ goals, store: db.goals, service, providers: () => registry.ids(), planner }) };
    };
    const { db, service, goals, plans } = connect();
    const projectId = service.registerProject({ name: "Smoke sintético", directories: [{ path: project }] }).id;
    const draft = goals.create({
      title: "Conferir pasta vazia", objective: "Ler a pasta do projeto, que está vazia, e relatar que não há arquivos. Planeje uma única etapa, somente de leitura.",
      projectId, areaIds: [], priority: "normal", criteria: [{ id: "relato", description: "O relato diz que a pasta está vazia.", kind: "operator_review" }],
      limits: { deadline: new Date(Date.now() + 86_400_000).toISOString(), maxTokens: 1_000_000, maxAttempts: 5, maxStepsWithoutProgress: 1 },
      allowedProviders: [provider], routingStrategy: "economy", autonomyProfile: "supervised"
    });
    const goal = plans.move(draft.id, "planning", { expectedRevision: draft.revision });
    const choice = { provider, model: model.id };
    const view = await orStop(plans.generate(goal.id, { requestId: randomUUID(), expectedRevision: goal.revision, confirmExternal: true,
      ceiling: { maxTokens: 200_000, maxDurationMinutes: timeoutMinutes }, planner: choice, agent: choice }));

    const { plan, review } = view.record!;
    const records = db.consumption.list();
    const total = records[0]?.tokens.total ?? null;
    Object.assign(report, { planVersion: plan.version, steps: plan.steps.length, tokens: total });
    checks.onePrompt = report.promptsSent === 1;
    checks.planSavedForReview = plan.version === 1 && plan.origin === "planner" && view.goal.status === "waiting_approval" && view.approval === null;
    checks.readOnlyPlan = plan.steps.every(({ permissions }) => !permissions.create && !permissions.edit);
    checks.consumptionRecorded = records.length === 1 && records[0]!.origin === "goal_planning" && records[0]!.state === "completed" && total !== null && total > 0;
    checks.consumptionMatches = total !== null && total === review.planner?.tokens && total === view.goal.usage.tokens && view.goal.usage.attempts === 1;

    const approved = plans.decide(goal.id, { expectedRevision: view.goal.revision, planVersion: plan.version, definitionVersion: view.goal.definitionVersion, decision: "approved" });
    db.close();
    const after = connect();
    const reopened = after.plans.view(goal.id);
    checks.approvalSurvivedRestart = approved.goal.status === "ready" && approved.approval?.planVersion === 1
      && isDeepStrictEqual([reopened.goal, reopened.record, reopened.approval], [approved.goal, approved.record, approved.approval]);
    checks.approvalStartedNothing = after.service.listTasks().length === 0 && after.db.consumption.list().length === 1
      && after.db.goals.listGoalReservations(goal.id).every(({ state }) => state === "settled") && report.promptsSent === 1;
  } catch (error) {
    report.reason = error instanceof Stop ? error.reason : signal.aborted ? "interrupted" : "planning_failed";
    // Only refusals with a status were written for the operator, and one that quotes a path is left out.
    const text = error instanceof Stop ? error.detail : error instanceof Error && "statusCode" in error ? error.message : null;
    report.detail = text !== null && /[\\/]/.test(text) ? null : text;
  } finally {
    const closing = current.planner?.closeAll();
    checks.processesEnded = await endProcesses().catch(() => false);
    const bell = new AbortController();
    await Promise.race([closing, delay(5_000, undefined, { signal: bell.signal }).catch(() => {})]);
    bell.abort();
    try { current.store?.close(); } catch { /* the folder check below reports what is left */ }
    checks.projectUntouched = await readdir(project).then((items) => items.length === 0, () => false);
    for (const [name, value] of environment) { if (value === undefined) delete process.env[name]; else process.env[name] = value; }
    await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 }).catch(() => {});
    checks.folderRemoved = !existsSync(root);
  }
  report.reason ??= Object.entries(checks).find(([, passed]) => !passed)?.[0] ?? null;
  report.ok = report.reason === null;
  return report;
}
