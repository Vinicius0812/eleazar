import { randomInt, randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readdir, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";

import { createGoalExecution, type GoalExecution } from "../src/control-room/goal-execution.js";
import { LocalGoalPlanService } from "../src/control-room/goal-plans.js";
import { LocalGoalService } from "../src/control-room/goals.js";
import type { AgentAdapter, AgentRunRequest } from "../src/core/contracts.js";
import { ControlRoomService } from "../src/core/control-room-service.js";
import { NotStartedError } from "../src/core/errors.js";
import { assessIsolation } from "../src/core/isolation.js";
import { ProviderRegistry, type ProviderRegistration } from "../src/core/provider-registry.js";
import { SqliteControlRoomStore } from "../src/persistence/sqlite-control-room-store.js";

export const goalExecutionSmokePrefix = "eleazar-smoke-execucao-";
const fileName = "nota.md";

export interface GoalExecutionSmokeOptions {
  registration: ProviderRegistration;
  /** Ends every agent process of this run. False when one may still be alive. */
  endProcesses: () => Promise<boolean>;
  /** Total time or Ctrl+C. */
  signal: AbortSignal;
  timeoutMinutes: number;
  temporary?: string | undefined;
}
/** Numbers, fixed names and the id of the model. Never the answer, a path, the account or the output of the CLI. */
export interface GoalExecutionSmokeReport {
  formatVersion: 1;
  ok: boolean;
  /** Stable code, or the first check that failed. */
  reason: string | null;
  /** Only texts written by Eleazar. */
  detail: string | null;
  provider: string;
  model: string | null;
  promptsSent: number;
  tokens: number | null;
  durationMs: number | null;
  checks: Record<string, boolean>;
}

class Stop extends Error {
  constructor(readonly reason: string, readonly detail: string | null = null) { super(reason); }
}

/**
 * One read-only step of a plan written by hand, through the same assembly the host uses, over a synthetic project and a
 * disposable database. The answer is accepted only when it has the code written in the file. Nothing is ever sent twice.
 */
export async function smokeGoalExecution({ registration, endProcesses, signal, timeoutMinutes, temporary = tmpdir() }: GoalExecutionSmokeOptions): Promise<GoalExecutionSmokeReport> {
  const { descriptor, adapter } = registration;
  const { id: provider } = descriptor;
  const checks: Record<string, boolean> = {};
  const report: GoalExecutionSmokeReport = { formatVersion: 1, ok: false, reason: null, detail: null, provider, model: null, promptsSent: 0, tokens: null, durationMs: null, checks };
  if (provider !== "claude" || descriptor.transport !== "acp" || !assessIsolation(descriptor, "area").eligible || !descriptor.supportsAutonomy || !adapter.verify) {
    return { ...report, reason: "not_eligible" };
  }

  const stopped = new Promise<never>((_resolve, reject) => {
    const stop = () => { reject(new Stop("interrupted", "O tempo total acabou ou o operador interrompeu.")); };
    if (signal.aborted) stop(); else signal.addEventListener("abort", stop, { once: true });
  });
  stopped.catch(() => {});
  const orStop = <T>(work: Promise<T>): Promise<T> => Promise.race([work, stopped]);

  const root = await realpath(await mkdtemp(join(await realpath(temporary), goalExecutionSmokePrefix)));
  const project = join(root, "projeto");
  // The temporary files of the CLI stay inside the disposable folder.
  const names = ["TEMP", "TMP", "TMPDIR"] as const;
  const environment = names.map((name) => [name, process.env[name]] as const);
  // Only in the file: neither the goal nor the prompt has it, so repeating it proves that the file was read.
  const code = String(randomInt(100_000, 1_000_000));
  const content = `Nota sintética do smoke.\nCódigo de conferência: ${code}\n`;
  const current: { store?: SqliteControlRoomStore; execution?: GoalExecution } = {};
  try {
    const scratch = join(root, "tmp");
    for (const folder of [project, scratch]) await mkdir(folder);
    await writeFile(join(project, fileName), content);
    for (const name of names) process.env[name] = scratch;

    const restricted = async ({ autonomy, cwd, additionalDirectories, sessionId, model, guardWrite, assertAreaScope }: AgentRunRequest) =>
      autonomy?.rules.read === "allow" && autonomy.rules.create === "deny" && autonomy.rules.edit === "deny" && guardWrite !== undefined && assertAreaScope !== undefined
      && !additionalDirectories?.length && sessionId === undefined && model === report.model && await realpath(cwd) === await realpath(project);
    const counted: AgentAdapter = {
      provider, supportedTasks: adapter.supportedTasks, health: () => adapter.health(), verify: (force) => adapter.verify!(force),
      run: async (request) => {
        const allowed = await restricted(request);
        if (!allowed || signal.aborted || request.signal?.aborted || report.promptsSent > 0) throw new NotStartedError("Envio recusado pelo smoke.");
        report.promptsSent += 1;
        checks.readOnlySession = true;
        checks.codeNotInPrompt = !request.prompt.includes(code);
        return adapter.run(request);
      }
    };
    const verification = await orStop(counted.verify!());
    if (!verification.connected || verification.authenticated !== true) throw new Stop("not_authenticated", "Entre na conta pelo próprio CLI antes de repetir.");
    const model = verification.models.find(({ id }) => id === "haiku") ?? verification.models.find(({ id, name }) => /haiku/i.test(`${id} ${name}`));
    if (!model) throw new Stop("model_unavailable", "O Claude não anunciou um modelo Haiku. Nada foi enviado.");
    report.model = model.id;

    // No preferences, custom providers or budgets of the everyday Eleazar are read.
    const registry = new ProviderRegistry([{ descriptor, adapter: counted }]);
    const connect = () => {
      const db = new SqliteControlRoomStore(join(root, "smoke.sqlite"));
      current.store = db;
      const service = new ControlRoomService(db);
      const providers = () => registry.ids();
      const goals = new LocalGoalService({ store: db.goals, service, providers, onChanged: (id) => { current.execution?.executor.pause(id); } });
      const plans = new LocalGoalPlanService({ goals, store: db.goals, service, providers });
      const execution = createGoalExecution({ goals, plans, store: db.goals, runs: db.goalRuns, service, registry, consumption: db.consumption, quota: () => null,
        // The agent is fixed in the plan, so Automatico is never asked.
        routing: { previewRouting: async () => { throw new Error("O smoke não usa o Automático."); } }, onError: () => { checks.endRecorded = false; } });
      current.execution = execution;
      return { db, service, goals, plans, execution };
    };
    const { db, service, goals, plans, execution: { controls, executor } } = connect();
    checks.endRecorded = true;
    const projectId = service.registerProject({ name: "Smoke sintético", directories: [{ path: project }] }).id;
    const draft = goals.create({
      title: "Conferir nota sintética", objective: "Ler a nota da pasta e informar o código de conferência escrito nela.", projectId, areaIds: [], priority: "normal",
      criteria: [
        { id: "nota", description: "A nota continua na pasta.", kind: "file", directoryId: null, path: fileName, expectation: "exists" },
        { id: "codigo", description: "A resposta traz o código escrito na nota.", kind: "operator_review" }
      ],
      limits: { deadline: new Date(Date.now() + 86_400_000).toISOString(), maxTokens: 1_000_000, maxAttempts: 1, maxStepsWithoutProgress: 1 },
      allowedProviders: [provider], routingStrategy: "economy", autonomyProfile: "supervised"
    });
    const { id } = draft;
    const planning = plans.move(id, "planning", { expectedRevision: draft.revision });
    const saved = plans.save(id, { expectedRevision: planning.revision, previousVersion: null, plan: { summary: "Uma leitura", steps: [{
      id: "ler", title: "Ler a nota", description: "Leitura de um arquivo curto.", instructions: `Leia ${fileName} e responda em uma linha com o código de conferência.`,
      projectId, areaIds: [], dependsOn: [], goalCriterionIds: ["nota", "codigo"], criteria: [], suggested: { provider, model: model.id }, estimates: { tokens: null, durationMinutes: null },
      limits: { maxTokens: 500_000, maxDurationMinutes: timeoutMinutes, maxAttempts: 1 }, permissions: { create: false, edit: false, targets: [] }, priority: "normal"
    }] } });
    const approved = plans.decide(id, { expectedRevision: saved.goal.revision, planVersion: 1, definitionVersion: 1, decision: "approved" });
    checks.manualPlanApproved = approved.goal.status === "ready" && approved.record?.plan.origin === "operator" && report.promptsSent === 0;

    const request = (change: object = {}) =>
      ({ requestId: randomUUID(), expectedRevision: goals.get(id).revision, planVersion: 1, definitionVersion: 1, confirmExternal: true, ...change });
    controls.start(id, request());
    await orStop(executor.settled(id));
    const view = controls.view(id);
    const [attempt] = view.attempts;
    const records = db.consumption.list();
    Object.assign(report, { tokens: attempt?.tokens ?? null, durationMs: attempt?.durationMs ?? null });
    if (attempt?.state !== "verifying") throw new Stop("execution_failed", view.goal.statusReason);

    checks.onePrompt = report.promptsSent === 1 && view.attempts.length === 1;
    checks.consumptionRecorded = records.length === 1 && records[0]!.id === `call:${attempt.id}` && records[0]!.origin === "goal_step" && records[0]!.state === "completed"
      && attempt.tokens !== null && attempt.tokens > 0;
    checks.consumptionMatches = attempt.tokens !== null && records[0]?.tokens.total === attempt.tokens && view.goal.usage.tokens === attempt.tokens && view.goal.usage.attempts === 1;
    checks.answerWaitsForDecision = view.goal.status === "paused" && view.decisions.length === 1 && view.decisions[0]!.criterionId === "codigo";
    checks.answerHasCode = controls.answer(id, attempt.id).text?.includes(code) === true;
    if (!checks.answerHasCode) throw new Stop("answerHasCode", "A resposta não trouxe o código da nota, e a etapa não foi aceita.");

    // Once for the step and once for the goal. Going on only verifies: the step has no attempt left.
    for (let round = 0; round < 2; round += 1) {
      const pending = controls.view(id).decisions[0];
      if (!pending) throw new Stop("verification_failed", "A verificação não pediu a decisão esperada.");
      const { attemptId, source, criterionId } = pending;
      controls.review(id, { requestId: randomUUID(), expectedRevision: goals.get(id).revision, attemptId, source, criterionId, accepted: true });
      controls.resume(id, request({ confirmResume: true }));
      await orStop(executor.settled(id));
    }
    checks.goalCompleted = goals.get(id).status === "completed";
    db.close();

    const after = connect();
    checks.completionSurvivedRestart = after.execution.executor.recoverInterrupted() === 0 && after.goals.get(id).status === "completed";
    const checkpoints = after.db.goalRuns.listGoalCheckpoints(id);
    checks.checkpointsSurvivedRestart = checkpoints.filter(({ moment }) => moment === "step_dispatching").length === 1
      && checkpoints.find(({ moment }) => moment === "step_answered")?.send === "confirmed" && checkpoints.at(-1)?.status === "completed" && checkpoints.at(-1)?.next === null;
    checks.nothingElseCreated = after.service.listTasks().length === 0 && after.db.consumption.list().length === 1
      && after.db.goals.listGoalReservations(id).every(({ state }) => state === "settled") && report.promptsSent === 1;
  } catch (error) {
    report.reason = error instanceof Stop ? error.reason : signal.aborted ? "interrupted" : "execution_failed";
    // Only refusals with a status were written for the operator, and one that quotes a path is left out.
    const text = error instanceof Stop ? error.detail : error instanceof Error && "statusCode" in error ? error.message : null;
    report.detail = text !== null && /[\\/]/.test(text) ? null : text;
  } finally {
    const closing = current.execution?.executor.closeAll();
    checks.processesEnded = await endProcesses().catch(() => false);
    const bell = new AbortController();
    await Promise.race([closing, delay(5_000, undefined, { signal: bell.signal }).catch(() => {})]);
    bell.abort();
    checks.executionEnded = current.execution?.executor.hasActive() !== true;
    try { current.store?.close(); } catch { /* the folder check below reports what is left */ }
    checks.projectUntouched = await Promise.all([readdir(project), readFile(join(project, fileName), "utf8")])
      .then(([items, text]) => items.length === 1 && text === content, () => false);
    for (const [name, value] of environment) { if (value === undefined) delete process.env[name]; else process.env[name] = value; }
    await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 }).catch(() => {});
    checks.folderRemoved = !existsSync(root);
  }
  report.reason ??= Object.entries(checks).find(([, passed]) => !passed)?.[0] ?? null;
  report.ok = report.reason === null;
  return report;
}
