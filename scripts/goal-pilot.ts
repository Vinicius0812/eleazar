import { randomInt, randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, relative, sep } from "node:path";
import { setTimeout as delay } from "node:timers/promises";

import { runGit } from "../src/adapters/git-runner.js";
import { createGoalExecution, type GoalExecution } from "../src/control-room/goal-execution.js";
import { LocalGoalPlanService } from "../src/control-room/goal-plans.js";
import { LocalGoalService } from "../src/control-room/goals.js";
import { ProjectAreas } from "../src/control-room/project-areas.js";
import type { AgentAdapter, AgentRunRequest } from "../src/core/contracts.js";
import { ControlRoomService } from "../src/core/control-room-service.js";
import { NotStartedError } from "../src/core/errors.js";
import { GitWorktreeProvisioner } from "../src/core/git-worktree-provisioner.js";
import type { GoalApprovalView } from "../src/core/goal-approval-types.js";
import { goalCompatibility } from "../src/core/goal-compatibility.js";
import { goalUnattendedAvailable } from "../src/core/goal-night.js";
import { ProviderRegistry } from "../src/core/provider-registry.js";
import { SqliteControlRoomStore } from "../src/persistence/sqlite-control-room-store.js";
import type { GoalExecutionSmokeOptions, GoalExecutionSmokeReport } from "./goal-execution-smoke.js";

export const goalPilotPrefix = "eleazar-piloto-meta-";
const maxPrompts = 2;
const areaFolder = "area";
const fileName = "resultado.md";
const filePath = `${areaFolder}/${fileName}`;
const everyAction = { after: 0, limit: 500, decision: null, attemptId: null };

/** Totals of the goal, and each step on its own. */
export interface GoalPilotReport extends GoalExecutionSmokeReport {
  steps: Array<{ id: string; state: string; tokens: number | null; durationMs: number | null }>;
}

class Stop extends Error {
  constructor(readonly reason: string, readonly detail: string | null = null) { super(reason); }
}

/**
 * A goal of two dependent steps, through the assembly of the host: the first creates one file in the worktree, the second
 * proves that it read that file. The script allows a single action, only when target and content are the expected ones, and
 * accepts the answer only when it has the code of the file. At most two prompts, never repeated. Nothing is committed.
 */
export async function runGoalPilot({ registration, endProcesses, signal, timeoutMinutes, temporary = tmpdir() }: GoalExecutionSmokeOptions): Promise<GoalPilotReport> {
  const { descriptor, adapter } = registration;
  const { id: provider } = descriptor;
  const checks: Record<string, boolean> = {};
  const report: GoalPilotReport = { formatVersion: 1, ok: false, reason: null, detail: null, provider, model: null, promptsSent: 0, tokens: null, durationMs: null, steps: [], checks };
  if (provider !== "claude" || descriptor.transport !== "acp" || !goalCompatibility(descriptor).write.eligible || !adapter.verify) return { ...report, reason: "not_eligible" };
  // The pilot is evidence for that decision, so it never runs after it.
  if (goalUnattendedAvailable) return { ...report, reason: "unattended_enabled" };

  const stopped = new Promise<never>((_resolve, reject) => {
    const stop = () => { reject(new Stop("interrupted", "O tempo total acabou ou o operador interrompeu.")); };
    if (signal.aborted) stop(); else signal.addEventListener("abort", stop, { once: true });
  });
  stopped.catch(() => {});
  const orStop = <T>(work: Promise<T>): Promise<T> => Promise.race([work, stopped]);

  const root = await realpath(await mkdtemp(join(await realpath(temporary), goalPilotPrefix)));
  const repository = join(root, "repositorio");
  const worktrees = join(root, "dados", "goal-worktrees");
  // The temporary files of the CLI and of Git stay inside the disposable folder.
  const names = ["TEMP", "TMP", "TMPDIR"] as const;
  const environment = names.map((name) => [name, process.env[name]] as const);
  // The second prompt never has it, so repeating it proves that the file was read.
  const code = String(randomInt(100_000, 1_000_000));
  const content = `Registro do piloto ${code}`;
  const same = (text: string | null) => text !== null && text.replace(/\r?\n$/, "") === content;
  const mainState = async () => JSON.stringify([await runGit(repository, ["--no-optional-locks", "status", "--porcelain", "--untracked-files=all"]), await runGit(repository, ["rev-parse", "HEAD"]),
    await runGit(repository, ["symbolic-ref", "HEAD"]), await readFile(join(repository, areaFolder, "base.md"), "utf8"), await readFile(join(repository, "solto.md"), "utf8")]);
  let mainBefore: string | null = null;
  const current: { store?: SqliteControlRoomStore; execution?: GoalExecution } = {};
  try {
    const [scratch, hooks] = [join(root, "tmp"), join(root, "sem-hooks")];
    for (const folder of [join(repository, areaFolder), scratch, hooks]) await mkdir(folder, { recursive: true });
    for (const name of names) process.env[name] = scratch;
    await writeFile(join(repository, areaFolder, "base.md"), "Base sintética.\n");
    // Neither the templates, the hooks, the signature nor the identity of the operator are used.
    await runGit(repository, ["init", "--quiet", `--template=${hooks}`], signal);
    // Before anything is added: Git must be answering about the repository created above, and not about one around it.
    if (await realpath((await runGit(repository, ["rev-parse", "--show-toplevel"], signal)).trim()) !== await realpath(repository)) throw new Stop("repository_unexpected");
    await runGit(repository, ["add", "."], signal);
    // The worktree needs a starting point. This is the only commit, and it comes before the goal.
    await runGit(repository, ["-c", `core.hooksPath=${hooks}`, "-c", "commit.gpgsign=false", "-c", "user.name=Piloto", "-c", "user.email=piloto@example.invalid",
      "commit", "--quiet", "-m", "base"], signal);
    await writeFile(join(repository, areaFolder, "base.md"), "Base sintética com rascunho.\n");
    await writeFile(join(repository, "solto.md"), "Sem commit.\n");
    mainBefore = await mainState();

    /** Before each prompt. Only the first session may write, and only by asking. */
    const isolated = async ({ autonomy, cwd, additionalDirectories, managedWorktreeRoots, sessionId, model, editPolicy, onPermission, onWriteReview, guardRead, guardWrite, assertAreaScope }: AgentRunRequest) => {
      const folder = await realpath(cwd);
      const inside = relative(worktrees, folder);
      const parts = inside.split(sep);
      // On Windows the relative path to another drive is absolute, and could also have three parts.
      if (isAbsolute(inside) || managedWorktreeRoots?.[0] === undefined || await realpath(managedWorktreeRoots[0]) !== dirname(folder)) return false;
      const writes = report.promptsSent === 0;
      return autonomy?.rules.read === "allow" && autonomy.rules.create === (writes ? "ask" : "deny") && autonomy.rules.edit === "deny" && editPolicy === (writes ? "scope" : "review")
        && onPermission !== undefined && onWriteReview !== undefined && guardRead !== undefined && guardWrite !== undefined && assertAreaScope !== undefined && !additionalDirectories?.length
        && managedWorktreeRoots.length === 1 && sessionId === undefined && model === report.model && parts.length === 3 && parts[0] !== ".." && parts[2] === areaFolder;
    };
    const counted: AgentAdapter = {
      provider, supportedTasks: adapter.supportedTasks, health: () => adapter.health(), verify: (force) => adapter.verify!(force),
      run: async (request) => {
        const allowed = await isolated(request);
        checks.isolatedSessions = allowed && checks.isolatedSessions !== false;
        // An answer that repeated the content would make the reading impossible to prove, so the second prompt is not spent.
        if (report.promptsSent > 0) checks.codeNotInPrompt = !request.prompt.includes(code);
        if (!allowed || checks.codeNotInPrompt === false || signal.aborted || request.signal?.aborted || report.promptsSent >= maxPrompts) throw new NotStartedError("Envio recusado pelo piloto.");
        report.promptsSent += 1;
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
      const db = new SqliteControlRoomStore(join(root, "dados", "piloto.sqlite"));
      current.store = db;
      const service = new ControlRoomService(db);
      const providers = () => registry.ids();
      const goals = new LocalGoalService({ store: db.goals, service, providers, onChanged: (id) => { current.execution?.executor.pause(id); } });
      const plans = new LocalGoalPlanService({ goals, store: db.goals, service, providers });
      const execution = createGoalExecution({ goals, plans, store: db.goals, runs: db.goalRuns, service, registry, consumption: db.consumption, quota: () => null,
        // The agent is fixed in the plan, so Automatico is never asked.
        routing: { previewRouting: async () => { throw new Error("O piloto não usa o Automático."); } }, approvals: "operator", audit: db.goalActions,
        isolation: { store: db.goalWorktrees, git: runGit, provisioner: new GitWorktreeProvisioner(worktrees, runGit) }, onError: () => { checks.endRecorded = false; } });
      current.execution = execution;
      return { db, service, goals, plans, execution };
    };
    const { db, service, goals, plans, execution } = connect();
    const { controls, executor } = execution;
    checks.endRecorded = true;
    const project = service.registerProject({ name: "Piloto sintético", directories: [{ path: repository }] });
    const projectId = project.id;
    const areaId = new ProjectAreas(service).create(projectId, project.directories[0]!.id, areaFolder, "Área sintética").id;
    const draft = goals.create({
      title: "Registrar e conferir", objective: "Criar um registro curto na Área e conferir o que foi gravado.", projectId, areaIds: [areaId], priority: "normal",
      criteria: [{ id: "arquivo", description: "O registro foi criado.", kind: "file", directoryId: null, path: filePath, expectation: "exists" }],
      limits: { deadline: new Date(Date.now() + 86_400_000).toISOString(), maxTokens: 400_000, maxAttempts: maxPrompts, maxStepsWithoutProgress: 2 },
      allowedProviders: [provider], routingStrategy: "economy", autonomyProfile: "supervised", permissions: { preset: "supervised" }
    });
    const { id } = draft;
    const common = { projectId, areaIds: [areaId], suggested: { provider, model: model.id }, estimates: { tokens: null, durationMinutes: null },
      limits: { maxTokens: 150_000, maxDurationMinutes: timeoutMinutes, maxAttempts: 1 }, priority: "normal" };
    const planning = plans.move(id, "planning", { expectedRevision: draft.revision });
    const saved = plans.save(id, { expectedRevision: planning.revision, previousVersion: null, plan: { summary: "Uma escrita e uma leitura", steps: [
      { ...common, id: "criar", title: "Criar o registro", description: "Criação de um arquivo curto.",
        instructions: `Use Write uma única vez para criar ${fileName} na pasta atual com exatamente esta linha: ${content}\nNão leia nem altere outros arquivos. Depois responda apenas: feito. Não repita o conteúdo do arquivo na resposta.`,
        dependsOn: [], goalCriterionIds: ["arquivo"], criteria: [], permissions: { create: true, edit: false, targets: [{ areaId, directoryId: null, path: fileName }] } },
      { ...common, id: "ler", title: "Conferir o registro", description: "Leitura do arquivo criado na etapa anterior.",
        instructions: `Leia ${fileName} na pasta atual e responda em uma linha com o número escrito nele.`,
        dependsOn: ["criar"], goalCriterionIds: [], criteria: [{ id: "leitura", description: "A resposta traz o número do registro.", kind: "operator_review" }],
        permissions: { create: false, edit: false, targets: [] } }
    ] } });
    plans.decide(id, { expectedRevision: saved.goal.revision, planVersion: 1, definitionVersion: 1, decision: "approved" });
    checks.approvalStartedNothing = report.promptsSent === 0 && db.goalWorktrees.listGoalWorktrees(id).length === 0;

    let asked = 0;
    /** Stands for the operator. Anything other than the first expected action pauses the goal, so nothing else is spent. */
    const decide = ({ id: approvalId, stepId, fingerprint, action, path, change }: GoalApprovalView) => {
      asked += 1;
      const exact = asked === 1 && stepId === "criar" && action === "create" && path === fileName && change.state === "available" && !change.truncated && change.before === null && same(change.after);
      checks.approvalMatched = exact;
      execution.approvals!.respond(id, approvalId, { requestId: randomUUID(), fingerprint, decision: exact ? "allow_once" : "pause" });
    };
    const request = (change: object = {}) => ({ requestId: randomUUID(), expectedRevision: goals.get(id).revision, planVersion: 1, definitionVersion: 1, confirmExternal: true, ...change });
    const measure = () => {
      const view = controls.view(id);
      report.steps = view.attempts.map(({ stepId, state, tokens, durationMs }) => ({ id: stepId, state, tokens, durationMs }));
      const sum = (values: Array<number | null>) => values.length && values.every((value) => value !== null) ? values.reduce<number>((total, value) => total + value!, 0) : null;
      // What never left spent nothing, and must not hide what the other step did.
      const sent = report.steps.filter(({ state }) => state !== "not_sent");
      report.tokens = sum(sent.map(({ tokens }) => tokens));
      report.durationMs = sum(sent.map(({ durationMs }) => durationMs));
      return view;
    };
    controls.start(id, request());
    while (executor.hasActive(id)) {
      await orStop(Promise.race([executor.settled(id), delay(50)]));
      for (const approval of execution.approvals!.list(id)) if (approval.outcome === null && approval.change.state === "available") decide(approval);
    }

    const waiting = measure();
    const [first, second] = ["criar", "ler"].map((step) => waiting.attempts.find(({ stepId }) => stepId === step));
    if (checks.approvalMatched === false) throw new Stop("approvalMatched", "O pedido do agente não era a criação esperada e foi recusado.");
    if (checks.codeNotInPrompt === false) throw new Stop("codeNotInPrompt", "A primeira resposta repetiu o conteúdo do arquivo, e a leitura não poderia ser provada. O segundo prompt não foi enviado.");
    if (first?.state !== "completed" || second?.state !== "verifying") throw new Stop("execution_failed", waiting.goal.statusReason);
    checks.dependencyRespected = first.finishedAt !== null && first.finishedAt <= second.startedAt;
    const pending = waiting.decisions[0];
    checks.answerWaitsForDecision = waiting.goal.status === "paused" && waiting.decisions.length === 1 && pending?.source === "step" && pending.criterionId === "leitura" && pending.attemptId === second.id;
    checks.answerHasCode = controls.answer(id, second.id).text?.includes(code) === true;
    if (!checks.answerHasCode || !checks.answerWaitsForDecision) throw new Stop("answerHasCode", "A resposta não trouxe o número do registro, e a etapa não foi aceita.");
    controls.review(id, { requestId: randomUUID(), expectedRevision: goals.get(id).revision, attemptId: second.id, source: "step", criterionId: "leitura", accepted: true });
    // Only verifies: neither step has an attempt left.
    controls.resume(id, request({ confirmResume: true }));
    await orStop(executor.settled(id));

    const view = measure();
    if (view.goal.status !== "completed") throw new Stop("verification_failed", view.goal.statusReason);
    checks.twoPrompts = report.promptsSent === maxPrompts && view.attempts.length === maxPrompts;
    const approvals = db.goalRuns.listGoalApprovals(id);
    checks.approvedOnce = asked === 1 && approvals.length === 1 && approvals[0]!.outcome === "allow_once";
    const [worktree] = view.worktrees;
    checks.worktreeIntact = view.worktrees.length === 1 && worktree!.issue === null && worktree!.sourceDirty;
    checks.fileWritten = same(await readFile(join(worktree!.path, areaFolder, fileName), "utf8").catch(() => null));
    checks.onlyThatFile = (await runGit(worktree!.path, ["--no-optional-locks", "status", "--porcelain", "--untracked-files=all"])).trim() === `?? ${filePath}`;
    const actions = () => current.execution!.actions!(id, everyAction).items;
    const audited = actions();
    const found = (decision: string) => audited.filter((item) => item.decision === decision).map(({ code: kind, action, path }) => [kind, action, path].join(" "));
    checks.auditComplete = found("authorized").join() === `operator create ${fileName}` && found("applied").join() === `observed create ${filePath}` && found("unexpected").length === 0;
    checks.auditWithoutContent = !JSON.stringify([audited, approvals]).includes(code);
    const records = db.consumption.list();
    checks.consumptionRecorded = records.length === maxPrompts && view.attempts.every(({ id: attemptId, tokens }) => tokens !== null && tokens > 0
      && records.some((item) => item.id === `call:${attemptId}` && item.origin === "goal_step" && item.state === "completed" && item.tokens.total === tokens));
    checks.consumptionMatches = report.tokens !== null && view.goal.usage.tokens === report.tokens && view.goal.usage.attempts === maxPrompts;
    db.close();

    const after = connect();
    checks.survivedRestart = after.execution.executor.recoverInterrupted() === 0 && after.goals.get(id).status === "completed" && actions().length === audited.length;
    const checkpoints = after.db.goalRuns.listGoalCheckpoints(id);
    const last = checkpoints.at(-1);
    const answered = checkpoints.filter(({ moment }) => moment === "step_answered");
    checks.checkpointsSurvivedRestart = checkpoints.filter(({ moment }) => moment === "step_dispatching").length === maxPrompts
      && answered.length === maxPrompts && answered.every(({ send }) => send === "confirmed") && last?.status === "completed" && last.next === null && last.approvals.pending === 0
      && last.progress.completed === 2 && last.usage.tokens === report.tokens;
    // Read only: neither a preview nor an approval of the delivery is asked.
    const delivery = await after.execution.delivery.report(id);
    const [delivered] = delivery.worktrees;
    checks.deliveryReport = delivery.ready && delivery.blockers.length === 0 && delivery.pending.length === 0 && delivery.progress.completed === 2 && delivery.progress.total === 2
      && delivery.evidence.length === maxPrompts && delivery.usage.tokens === report.tokens && delivery.worktrees.length === 1 && delivered!.issue === null && delivered!.changedSinceGoal === false
      && delivered!.pending.length === 1 && delivered!.pending[0]!.path === filePath && delivered!.pending[0]!.kind === "added" && delivered!.pending[0]!.blocked === null;
    checks.deliveryDiff = (await after.execution.delivery.diff(id, delivered!.directoryId, filePath, "pending")).diff.includes(content);
    checks.nothingCommitted = delivered!.commits.length === 0 && delivered!.committed.length === 0 && delivered!.head === delivered!.baseCommit;
    checks.noRemote = delivered!.remote === null && (await runGit(repository, ["remote"])).trim() === "";
    checks.nothingToReconcile = after.execution.controls.view(id).changes.length === 0;
    checks.nothingElseCreated = after.service.listTasks().length === 0 && after.db.consumption.list().length === maxPrompts && report.promptsSent === maxPrompts;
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
    // Also after a failure. Null: it stopped before there was anything to preserve.
    if (mainBefore !== null) checks.mainPreserved = await mainState().then((state) => state === mainBefore, () => false) && !existsSync(join(repository, areaFolder, fileName));
    for (const [name, value] of environment) { if (value === undefined) delete process.env[name]; else process.env[name] = value; }
    // Only the folder created above. The worktree and its branch exist nowhere else.
    await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 }).catch(() => {});
    checks.folderRemoved = !existsSync(root);
  }
  report.reason ??= Object.entries(checks).find(([, passed]) => !passed)?.[0] ?? null;
  report.ok = report.reason === null;
  return report;
}
