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
import { ProviderRegistry } from "../src/core/provider-registry.js";
import { SqliteControlRoomStore } from "../src/persistence/sqlite-control-room-store.js";
import type { GoalExecutionSmokeOptions, GoalExecutionSmokeReport } from "./goal-execution-smoke.js";

export const goalWriteSmokePrefix = "eleazar-smoke-escrita-";
const areaFolder = "area";
const fileName = "resultado.md";
const everyAction = { after: 0, limit: 500, decision: null, attemptId: null };

class Stop extends Error {
  constructor(readonly reason: string, readonly detail: string | null = null) { super(reason); }
}

/**
 * One step that creates one file, through the assembly of the host: worktree, approval by action and audit. The repository is
 * synthetic, already has uncommitted changes, and must end exactly as it was. The script stands for the operator and allows a
 * single action, only when its target and content are the expected ones. Nothing is ever sent twice.
 */
export async function smokeGoalWrite({ registration, endProcesses, signal, timeoutMinutes, temporary = tmpdir() }: GoalExecutionSmokeOptions): Promise<GoalExecutionSmokeReport> {
  const { descriptor, adapter } = registration;
  const { id: provider } = descriptor;
  const checks: Record<string, boolean> = {};
  const report: GoalExecutionSmokeReport = { formatVersion: 1, ok: false, reason: null, detail: null, provider, model: null, promptsSent: 0, tokens: null, durationMs: null, checks };
  if (provider !== "claude" || descriptor.transport !== "acp" || !goalCompatibility(descriptor).write.eligible || !adapter.verify) return { ...report, reason: "not_eligible" };

  const stopped = new Promise<never>((_resolve, reject) => {
    const stop = () => { reject(new Stop("interrupted", "O tempo total acabou ou o operador interrompeu.")); };
    if (signal.aborted) stop(); else signal.addEventListener("abort", stop, { once: true });
  });
  stopped.catch(() => {});
  const orStop = <T>(work: Promise<T>): Promise<T> => Promise.race([work, stopped]);

  const root = await realpath(await mkdtemp(join(await realpath(temporary), goalWriteSmokePrefix)));
  const repository = join(root, "repositorio");
  const worktrees = join(root, "dados", "goal-worktrees");
  // The temporary files of the CLI and of Git stay inside the disposable folder.
  const names = ["TEMP", "TMP", "TMPDIR"] as const;
  const environment = names.map((name) => [name, process.env[name]] as const);
  const content = `Escrita conferida ${randomInt(100_000, 1_000_000)}`;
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
    await runGit(repository, ["-c", `core.hooksPath=${hooks}`, "-c", "commit.gpgsign=false", "-c", "user.name=Smoke", "-c", "user.email=smoke@example.invalid",
      "commit", "--quiet", "-m", "base"], signal);
    await writeFile(join(repository, areaFolder, "base.md"), "Base sintética com rascunho.\n");
    await writeFile(join(repository, "solto.md"), "Sem commit.\n");
    mainBefore = await mainState();

    const isolated = async ({ autonomy, cwd, additionalDirectories, managedWorktreeRoots, sessionId, model, editPolicy, onPermission, onWriteReview, guardRead, guardWrite, assertAreaScope }: AgentRunRequest) => {
      const folder = await realpath(cwd);
      const inside = relative(worktrees, folder);
      const parts = inside.split(sep);
      // On Windows the relative path to another drive is absolute, and could also have three parts.
      if (isAbsolute(inside) || managedWorktreeRoots?.[0] === undefined || await realpath(managedWorktreeRoots[0]) !== dirname(folder)) return false;
      return autonomy?.rules.read === "allow" && autonomy.rules.create === "ask" && autonomy.rules.edit === "deny" && editPolicy === "scope" && onPermission !== undefined
        && onWriteReview !== undefined && guardRead !== undefined && guardWrite !== undefined && assertAreaScope !== undefined && !additionalDirectories?.length && managedWorktreeRoots?.length === 1
        && sessionId === undefined && model === report.model && parts.length === 3 && parts[0] !== ".." && parts[2] === areaFolder;
    };
    const counted: AgentAdapter = {
      provider, supportedTasks: adapter.supportedTasks, health: () => adapter.health(), verify: (force) => adapter.verify!(force),
      run: async (request) => {
        const allowed = await isolated(request);
        if (!allowed || signal.aborted || request.signal?.aborted || report.promptsSent > 0) throw new NotStartedError("Envio recusado pelo smoke.");
        report.promptsSent += 1;
        checks.isolatedSession = true;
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
      const db = new SqliteControlRoomStore(join(root, "dados", "smoke.sqlite"));
      current.store = db;
      const service = new ControlRoomService(db);
      const providers = () => registry.ids();
      const goals = new LocalGoalService({ store: db.goals, service, providers, onChanged: (id) => { current.execution?.executor.pause(id); } });
      const plans = new LocalGoalPlanService({ goals, store: db.goals, service, providers });
      const execution = createGoalExecution({ goals, plans, store: db.goals, runs: db.goalRuns, service, registry, consumption: db.consumption, quota: () => null,
        // The agent is fixed in the plan, so Automatico is never asked.
        routing: { previewRouting: async () => { throw new Error("O smoke não usa o Automático."); } }, approvals: "operator", audit: db.goalActions,
        isolation: { store: db.goalWorktrees, git: runGit, provisioner: new GitWorktreeProvisioner(worktrees, runGit) }, onError: () => { checks.endRecorded = false; } });
      current.execution = execution;
      return { db, service, goals, plans, execution };
    };
    const { db, service, goals, plans, execution } = connect();
    const { controls, executor } = execution;
    checks.endRecorded = true;
    const project = service.registerProject({ name: "Smoke sintético", directories: [{ path: repository }] });
    const projectId = project.id;
    const areaId = new ProjectAreas(service).create(projectId, project.directories[0]!.id, areaFolder, "Área sintética").id;
    const draft = goals.create({
      title: "Criar arquivo sintético", objective: "Criar um arquivo curto na Área.", projectId, areaIds: [areaId], priority: "normal",
      criteria: [{ id: "arquivo", description: "O arquivo foi criado.", kind: "file", directoryId: null, path: `${areaFolder}/${fileName}`, expectation: "exists" }],
      limits: { deadline: new Date(Date.now() + 86_400_000).toISOString(), maxTokens: 1_000_000, maxAttempts: 1, maxStepsWithoutProgress: 1 },
      allowedProviders: [provider], routingStrategy: "economy", autonomyProfile: "supervised", permissions: { preset: "supervised" }
    });
    const { id } = draft;
    const planning = plans.move(id, "planning", { expectedRevision: draft.revision });
    const saved = plans.save(id, { expectedRevision: planning.revision, previousVersion: null, plan: { summary: "Uma escrita", steps: [{
      id: "criar", title: "Criar o arquivo", description: "Criação de um arquivo curto.",
      instructions: `Use Write uma única vez para criar ${fileName} na pasta atual com exatamente esta linha: ${content}\nNão leia nem altere outros arquivos. Depois responda apenas: feito.`,
      projectId, areaIds: [areaId], dependsOn: [], goalCriterionIds: ["arquivo"], criteria: [], suggested: { provider, model: model.id }, estimates: { tokens: null, durationMinutes: null },
      limits: { maxTokens: 500_000, maxDurationMinutes: timeoutMinutes, maxAttempts: 1 },
      permissions: { create: true, edit: false, targets: [{ areaId, directoryId: null, path: fileName }] }, priority: "normal"
    }] } });
    plans.decide(id, { expectedRevision: saved.goal.revision, planVersion: 1, definitionVersion: 1, decision: "approved" });
    checks.approvalStartedNothing = report.promptsSent === 0 && db.goalWorktrees.listGoalWorktrees(id).length === 0;

    let asked = 0;
    /** Stands for the operator. Anything other than the first expected action pauses the goal, so nothing else is spent. */
    const decide = ({ id: approvalId, fingerprint, action, path, change }: GoalApprovalView) => {
      asked += 1;
      const exact = asked === 1 && action === "create" && path === fileName && change.state === "available" && !change.truncated && change.before === null && same(change.after);
      checks.approvalMatched = exact;
      execution.approvals!.respond(id, approvalId, { requestId: randomUUID(), fingerprint, decision: exact ? "allow_once" : "pause" });
    };
    controls.start(id, { requestId: randomUUID(), expectedRevision: goals.get(id).revision, planVersion: 1, definitionVersion: 1, confirmExternal: true });
    while (executor.hasActive(id)) {
      await orStop(Promise.race([executor.settled(id), delay(50)]));
      for (const approval of execution.approvals!.list(id)) if (approval.outcome === null && approval.change.state === "available") decide(approval);
    }

    const view = controls.view(id);
    const [attempt] = view.attempts;
    const records = db.consumption.list();
    Object.assign(report, { tokens: attempt?.tokens ?? null, durationMs: attempt?.durationMs ?? null });
    if (checks.approvalMatched === false) throw new Stop("approvalMatched", "O pedido do agente não era a criação esperada e foi recusado.");
    if (view.goal.status !== "completed" || attempt?.state !== "completed") throw new Stop("execution_failed", view.goal.statusReason);

    checks.onePrompt = report.promptsSent === 1 && view.attempts.length === 1;
    const approvals = db.goalRuns.listGoalApprovals(id);
    checks.approvedOnce = asked === 1 && approvals.length === 1 && approvals[0]!.outcome === "allow_once";
    const [worktree] = view.worktrees;
    checks.worktreeIntact = view.worktrees.length === 1 && worktree!.issue === null && worktree!.sourceDirty;
    checks.fileWritten = same(await readFile(join(worktree!.path, areaFolder, fileName), "utf8").catch(() => null));
    checks.onlyThatFile = (await runGit(worktree!.path, ["--no-optional-locks", "status", "--porcelain", "--untracked-files=all"])).trim() === `?? ${areaFolder}/${fileName}`;
    const actions = () => current.execution!.actions!(id, everyAction).items;
    const audited = actions();
    const found = (decision: string) => audited.filter((item) => item.decision === decision).map(({ code, action, path }) => [code, action, path].join(" "));
    checks.auditComplete = found("authorized").join() === `operator create ${fileName}` && found("applied").join() === `observed create ${areaFolder}/${fileName}` && found("unexpected").length === 0;
    checks.auditWithoutContent = !JSON.stringify([audited, approvals]).includes(content);
    checks.consumptionRecorded = records.length === 1 && records[0]!.id === `call:${attempt.id}` && records[0]!.origin === "goal_step" && records[0]!.state === "completed"
      && attempt.tokens !== null && attempt.tokens > 0;
    checks.consumptionMatches = attempt.tokens !== null && records[0]?.tokens.total === attempt.tokens && view.goal.usage.tokens === attempt.tokens && view.goal.usage.attempts === 1;
    db.close();

    const after = connect();
    checks.survivedRestart = after.execution.executor.recoverInterrupted() === 0 && after.goals.get(id).status === "completed" && actions().length === audited.length;
    const checkpoints = after.db.goalRuns.listGoalCheckpoints(id);
    checks.checkpointsSurvivedRestart = checkpoints.filter(({ moment }) => moment === "step_dispatching").length === 1
      && checkpoints.find(({ moment }) => moment === "step_answered")?.send === "confirmed" && checkpoints.at(-1)?.status === "completed"
      && checkpoints.at(-1)?.next === null && checkpoints.at(-1)?.approvals.pending === 0;
    checks.nothingToReconcile = after.execution.controls.view(id).changes.length === 0;
    checks.nothingElseCreated = after.service.listTasks().length === 0 && after.db.consumption.list().length === 1 && report.promptsSent === 1;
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
