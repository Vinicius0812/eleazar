import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import Database from "better-sqlite3";

import { runGit } from "../src/adapters/git-runner.js";
import type { LocalProject } from "../src/core/control-room.js";
import type { ProjectArea } from "../src/core/project-area.js";
import type { GoalApprovalView } from "../src/core/goal-approval-types.js";
import type { GoalActionPage } from "../src/core/goal-isolation-types.js";
import type { GoalPlanView } from "../src/core/goal-plan-types.js";
import type { GoalRunView } from "../src/core/goal-run-types.js";
import type { Goal } from "../src/core/goal-types.js";
import { expect, labLimit, labProviderId, listProcesses, readJournal, survivors, waitFor, type JournalEntry, type LabFolders, type LabHost } from "./operations-lab.js";

/** Goals of the real engine, through the API of the host, with the simulated Claude. The lab stands for the operator. */
type Scenario = "read" | "heavy" | "hold" | "write" | "write-hold";
interface Step { scenario: Scenario; marker: string; file: string }
interface LabGoal { id: string; steps: Step[]; planVersion: number }
export const goalExercises = ["write", "approval", "cancel", "limits", "verification"] as const;
export type GoalExercise = (typeof goalExercises)[number];
export const goalCuts = ["write", "approval"] as const;
export type GoalCutKind = (typeof goalCuts)[number];
export interface GoalCut { kind: GoalCutKind; goal: LabGoal }

const area = "area";
const stepTokens = 500;
const newStep = (scenario: Scenario, file?: string): Step => {
  const marker = `m${randomUUID().slice(0, 8)}`;
  return { scenario, marker, file: file ?? `${marker}.md` };
};

export class GoalLab {
  readonly counts = { exercised: 0, cutsRecovered: 0 };
  readonly #repository: string;
  #projectId = "";
  #areaId = "";
  #original = "";
  constructor(private readonly host: LabHost, private readonly lab: LabFolders) { this.#repository = join(lab.root, "goal-repository"); }

  /** A repository of its own: the other projects stay without Git. */
  async prepare(): Promise<void> {
    const { signal } = this.host;
    const hooks = join(this.lab.root, "no-hooks");
    for (const path of [join(this.#repository, area), hooks]) mkdirSync(path, { recursive: true });
    writeFileSync(join(this.#repository, area, "base.md"), "Base sintética.\n");
    await runGit(this.#repository, ["init", "--quiet", `--template=${hooks}`], signal);
    expect(existsSync(join(this.#repository, ".git", "HEAD")), "repository_unexpected", "O repositório sintético não foi criado.");
    await runGit(this.#repository, ["add", "."], signal);
    await runGit(this.#repository, ["-c", `core.hooksPath=${hooks}`, "-c", "commit.gpgsign=false", "-c", "user.name=Ensaio", "-c", "user.email=ensaio@example.invalid",
      "commit", "--quiet", "-m", "base"], signal);
    this.#original = await this.#state();
    const project = await this.host.call<LocalProject>("/projects", { name: "Metas sintéticas", path: this.#repository });
    this.#projectId = project.id;
    await this.host.call(`/autonomy?projectId=${encodeURIComponent(project.id)}`, { policy: { profile: "automatic", rules: {}, paths: [] } });
    this.#areaId = (await this.host.call<ProjectArea>(`/projects/${encodeURIComponent(project.id)}/areas`, { directoryId: project.directories[0]!.id, path: area, name: "Área sintética" })).id;
  }
  /** One more slot in the host, never for the simulated tasks: a goal may run beside a full queue. */
  async reserveSlot(): Promise<void> { await this.host.call("/execution-limits", { global: labLimit + 1, providers: { [labProviderId]: labLimit } }); }

  view(goal: LabGoal): Promise<GoalRunView> { return this.host.call<GoalRunView>(`/goals/${goal.id}/execution`); }
  /** The folder of the operator must end as it was: goals only write in their worktrees. */
  async repositoryUntouched(): Promise<boolean> { return await this.#state() === this.#original; }
  async #state(): Promise<string> {
    return JSON.stringify([await runGit(this.#repository, ["--no-optional-locks", "status", "--porcelain", "--untracked-files=all"]), await runGit(this.#repository, ["rev-parse", "HEAD"]),
      readdirSync(join(this.#repository, area)), readFileSync(join(this.#repository, area, "base.md"), "utf8")]);
  }

  /** With the queue full: the goal takes no slot beyond the limit, and pausing it there proves that nothing was sent. */
  async checkSlotWait(): Promise<void> {
    const goal = await this.#approved([newStep("read")]);
    await this.#start(goal);
    await waitFor(async () => (await this.view(goal)).checkpoint?.send === "dispatching", 60_000, "goal_not_waiting", "A etapa não chegou à espera por uma vaga.", this.host.signal);
    await delay(3_000, undefined, { signal: this.host.signal });
    expect(this.#prompts(goal) === 0, "goal_over_limit", "Uma meta enviou uma etapa com todas as vagas ocupadas.");
    await this.host.call(`/goals/${goal.id}/execution/pause`, {});
    const view = await this.#settled(goal);
    expect(view.goal.status === "paused" && view.attempts[0]?.state === "not_sent" && view.goal.usage.attempts === 0 && view.next?.action === "send" && this.#prompts(goal) === 0,
      "goal_wait_charged", "Uma etapa pausada na fila não ficou como não enviada.");
    await this.#cancel(goal);
  }

  async exercise(kind: GoalExercise): Promise<void> {
    if (kind === "write" || kind === "approval") await this.#complete(kind);
    else if (kind === "cancel") await this.#cancelRunning();
    else if (kind === "limits") await this.#overspend();
    else await this.#unproven();
    this.counts.exercised += 1;
  }

  /** Leaves a turn in progress, with a file already written or with an action waiting for the operator. */
  async beginCut(kind: GoalCutKind): Promise<GoalCut> {
    const goal = await this.#approved([newStep(kind === "write" ? "write-hold" : "write")], { preset: kind === "write" ? "development" : "supervised" });
    await this.#start(goal);
    if (kind === "write") await this.#journaled(goal, "goal_write");
    else await this.#pendingApproval(goal);
    return { kind, goal };
  }

  /** After the crash, once the host is back and had time to resend by mistake. */
  async checkCut({ kind, goal }: GoalCut): Promise<void> {
    const { goal: { status }, active, run, attempts: [attempt], next, approvals, worktrees } = await this.view(goal);
    expect(status === "paused" && !active && run?.status === "paused" && attempt?.state === "interrupted" && attempt.tokens === null && next?.action === "replan",
      "goal_not_interrupted", "A meta interrompida pela queda não ficou pausada com o envio sem resultado.");
    expect(this.#prompts(goal) === 1, "goal_prompt_repeated", "Uma etapa interrompida foi reenviada.");
    expect(await this.host.refused(`/goals/${goal.id}/execution/resume`, await this.#request(goal, { confirmResume: true })), "goal_uncertain_resumed", "Um envio sem resultado conhecido pôde ser retomado.");
    const [worktree] = worktrees;
    expect(worktree && worktree.issue === null, "goal_worktree_lost", "A worktree da meta não sobreviveu à queda.");
    const written = existsSync(join(worktree.path, area, goal.steps[0]!.file));
    if (kind === "approval") {
      const decided = await this.host.call<GoalApprovalView[]>(`/goals/${goal.id}/execution/approvals`);
      expect(!approvals.length && decided.length === 1 && decided[0]!.outcome === "cancelled" && !written, "goal_approval_survived", "A aprovação pendente não foi encerrada pela queda.");
      await this.#cancel(goal);
    } else {
      expect(written, "goal_partial_lost", "O arquivo escrito antes da queda não foi mantido.");
      await this.#reconcile(goal);
    }
    this.counts.cutsRecovered += 1;
  }

  /** A turn that only ends with the host. */
  async hold(): Promise<void> {
    const goal = await this.#approved([newStep("hold")]);
    await this.#start(goal);
    await this.#journaled(goal, "goal_prompt");
  }

  async #complete(kind: "write" | "approval"): Promise<void> {
    const goal = await this.#approved([newStep("write")], { preset: kind === "write" ? "development" : "supervised" });
    await this.#start(goal);
    if (kind === "approval") {
      const { id, fingerprint } = await this.#pendingApproval(goal);
      expect(!this.#entries(goal, "goal_write").length, "goal_wrote_unapproved", "O agente escreveu antes da decisão.");
      await this.host.call(`/goals/${goal.id}/execution/approvals/${id}`, { requestId: randomUUID(), fingerprint, decision: "allow_once" });
    }
    await this.#assertCompleted(goal);
    const { items } = await this.host.call<GoalActionPage>(`/goals/${goal.id}/execution/actions`);
    const found = (decision: string) => items.filter((item) => item.decision === decision);
    expect(found("authorized").length === 1 && found("authorized")[0]!.code === (kind === "write" ? "policy" : "operator") && found("applied").length === 1 && !found("unexpected").length,
      "goal_audit_differs", "A auditoria da escrita não corresponde ao que foi autorizado.");
  }

  async #cancelRunning(): Promise<void> {
    const goal = await this.#approved([newStep("hold")]);
    await this.#start(goal);
    await this.#journaled(goal, "goal_prompt");
    await this.#cancel(goal);
    await this.#settled(goal);
    const pids = new Set(this.#entries(goal, "goal_prompt").map(({ pid }) => pid));
    await waitFor(async () => survivors(await listProcesses(), readJournal(this.lab.journal).filter(({ pid }) => pids.has(pid))).agents === 0,
      30_000, "goal_cancel_left_process", "O agente de uma meta cancelada continuou aberto.", this.host.signal);
    expect((await this.view(goal)).goal.status === "cancelled", "goal_cancel_lost", "O cancelamento da meta não ficou registrado.");
  }

  /** The first step uses more than its share, and what is left does not cover the second one. */
  async #overspend(): Promise<void> {
    const goal = await this.#approved([newStep("heavy"), newStep("read")], { maxTokens: 2 * stepTokens });
    await this.#start(goal);
    const { goal: { status, usage } } = await this.#settled(goal);
    expect(status === "paused" && usage.tokens === 900 && usage.attempts === 1 && this.#prompts(goal) === 1, "goal_limit_ignored", "O teto de tokens da meta não barrou a etapa seguinte.");
    await this.#cancel(goal);
  }

  /** The agent says that it ended, and the expected file does not exist. */
  async #unproven(): Promise<void> {
    const goal = await this.#approved([newStep("read")], { missing: true });
    await this.#start(goal);
    const { goal: { status }, attempts } = await this.#settled(goal);
    expect(status === "paused" && attempts.length === 1 && attempts[0]!.state === "failed", "goal_trusted_answer", "Uma etapa foi aceita só pela resposta do agente.");
    await this.#cancel(goal);
  }

  /** Another plan is the only way on, and it still asks about the partial work before sending. */
  async #reconcile(goal: LabGoal): Promise<void> {
    const { goal: { revision } } = await this.view(goal);
    await this.host.call(`/goals/${goal.id}/execution/replan`, { expectedRevision: revision, reason: "Ensaio da conciliação" });
    const next: LabGoal = { ...goal, planVersion: goal.planVersion + 1, steps: [newStep("write", goal.steps[0]!.file)] };
    await this.#plan(next, "development");
    await this.#start(next);
    const { goal: found, changes } = await this.#settled(next);
    expect(found.status === "paused" && changes.length === 1 && this.#prompts(next) === 0, "goal_change_ignored", "O trabalho parcial da queda não foi apresentado antes do novo envio.");
    const resume = `/goals/${goal.id}/execution/resume`;
    expect(await this.host.refused(resume, await this.#request(next, { confirmResume: true })), "goal_change_unconfirmed", "A meta continuou sem aceitar a mudança na worktree.");
    await this.host.call(resume, await this.#request(next, { confirmResume: true, acceptChanges: changes.map(({ digest }) => digest) }));
    await this.#assertCompleted(next);
  }

  async #assertCompleted(goal: LabGoal): Promise<void> {
    const { goal: { status }, attempts } = await this.#settled(goal);
    const ended = this.#entries(goal, "goal_end").reduce((sum, { total }) => sum + (total ?? 0), 0);
    expect(status === "completed" && this.#prompts(goal) === goal.steps.length, "goal_not_completed", "Uma meta simulada não foi concluída com um envio por etapa.");
    expect(attempts.reduce((sum, { tokens }) => sum + (tokens ?? 0), 0) === ended, "goal_usage_differs", "O consumo da meta difere do informado pelo agente.");
  }

  async #approved(steps: Step[], { preset = "development", maxTokens = 10_000, missing = false }: { preset?: "development" | "supervised"; maxTokens?: number; missing?: boolean } = {}): Promise<LabGoal> {
    const file = missing || steps.some(writes) ? steps[0]!.file : "base.md";
    const { id } = await this.host.call<Goal>("/goals", {
      title: "Meta sintética", objective: "Exercitar o motor de metas.", projectId: this.#projectId, areaIds: [this.#areaId], priority: "normal",
      criteria: [{ id: "resultado", description: "O arquivo existe.", kind: "file", directoryId: null, path: `${area}/${file}`, expectation: "exists" }],
      limits: { deadline: new Date(Date.now() + 86_400_000).toISOString(), maxTokens, maxAttempts: 10, maxStepsWithoutProgress: 3 },
      allowedProviders: ["claude"], routingStrategy: "economy", autonomyProfile: "automatic", permissions: { preset }
    });
    const goal: LabGoal = { id, steps, planVersion: 1 };
    await this.host.call(`/goals/${id}/planning`, { expectedRevision: await this.#revision(goal) });
    await this.#plan(goal, preset);
    return goal;
  }

  async #plan(goal: LabGoal, preset: "development" | "supervised"): Promise<void> {
    const steps = goal.steps.map((step, index) => ({
      id: `etapa-${index + 1}`, title: `Etapa ${index + 1}`, description: "Etapa do ensaio.", instructions: `[meta:${step.scenario}:${step.marker}:${step.file}]`,
      projectId: this.#projectId, areaIds: [this.#areaId], dependsOn: index ? [`etapa-${index}`] : [], goalCriterionIds: ["resultado"], criteria: [],
      suggested: { provider: "claude", model: "haiku" }, estimates: { tokens: null, durationMinutes: null }, limits: { maxTokens: stepTokens, maxDurationMinutes: 10, maxAttempts: 1 },
      permissions: writes(step) ? { create: true, edit: true, targets: [{ areaId: this.#areaId, directoryId: null, path: step.file }] } : { create: false, edit: false, targets: [] },
      priority: "normal"
    }));
    const saved = await this.host.call<GoalPlanView>(`/goals/${goal.id}/plans`, { expectedRevision: await this.#revision(goal), previousVersion: goal.planVersion === 1 ? null : goal.planVersion - 1,
      plan: { summary: `Plano sintético (${preset})`, steps } });
    await this.host.call(`/goals/${goal.id}/plans/decision`, { expectedRevision: saved.goal.revision, planVersion: goal.planVersion, definitionVersion: 1, decision: "approved" });
  }

  async #revision(goal: LabGoal): Promise<number> { return (await this.view(goal)).goal.revision; }
  async #request(goal: LabGoal, change: object = {}) {
    return { requestId: randomUUID(), expectedRevision: await this.#revision(goal), planVersion: goal.planVersion, definitionVersion: 1, confirmExternal: true, ...change };
  }
  async #start(goal: LabGoal): Promise<void> { await this.host.call(`/goals/${goal.id}/execution/start`, await this.#request(goal)); }
  async #cancel(goal: LabGoal): Promise<void> { await this.host.call(`/goals/${goal.id}/execution/cancel`, {}); }
  async #settled(goal: LabGoal): Promise<GoalRunView> {
    let view: GoalRunView | undefined;
    await waitFor(async () => !(view = await this.view(goal)).active, 60_000, "goal_not_settled", "Uma meta simulada não parou no tempo esperado.", this.host.signal);
    return view!;
  }
  async #pendingApproval(goal: LabGoal): Promise<GoalApprovalView> {
    let found: GoalApprovalView | undefined;
    await waitFor(async () => (found = (await this.host.call<GoalApprovalView[]>(`/goals/${goal.id}/execution/approvals`)).find(({ outcome, change }) => outcome === null && change.state === "available")),
      60_000, "goal_approval_missing", "O pedido de aprovação não chegou ao operador.", this.host.signal);
    return found!;
  }
  async #journaled(goal: LabGoal, event: JournalEntry["event"]): Promise<void> {
    await waitFor(() => this.#entries(goal, event).length > 0, 60_000, "goal_not_sent", "Uma etapa simulada não chegou ao agente.", this.host.signal);
  }
  #entries({ steps }: LabGoal, event: JournalEntry["event"]): JournalEntry[] {
    const markers = new Set(steps.map(({ marker }) => marker));
    return readJournal(this.lab.journal).filter((entry) => entry.event === event && markers.has(entry.marker ?? ""));
  }
  #prompts(goal: LabGoal): number { return this.#entries(goal, "goal_prompt").length; }
}
const writes = ({ scenario }: Step) => scenario === "write" || scenario === "write-hold";

export interface GoalAttemptEvidence { state: string; tokens: number | null; records: number; recorded: number | null }
/** What the simulated Claude received against what the host recorded. Empty when everything matches. */
export function compareGoalEvidence(attempts: readonly GoalAttemptEvidence[], journal: readonly JournalEntry[]): string[] {
  const problems = new Set<string>();
  const markers = journal.flatMap(({ event, marker }) => event === "goal_prompt" ? [marker] : []);
  const sent = attempts.filter(({ state }) => state !== "not_sent");
  if (new Set(markers).size !== markers.length) problems.add("goal_prompt_repeated");
  if (markers.length !== sent.length) problems.add("goal_prompts_differ");
  for (const { state, tokens, records, recorded } of sent) {
    if (state === "sending") problems.add("goal_attempt_left_open");
    if (records !== 1) problems.add("goal_consumption_count");
    else if (recorded !== tokens) problems.add("goal_consumption_differs");
  }
  return [...problems];
}

export interface GoalEvidence { goals: Record<string, number>; attempts: number; prompts: number; problems: string[] }
/** Read only, after the host ended. */
export function inspectGoals(lab: LabFolders): GoalEvidence {
  const db = new Database(join(lab.data, ".eleazar", "control-room.sqlite"), { readonly: true, fileMustExist: true });
  try {
    const count = (sql: string) => db.prepare(sql).pluck().get() as number;
    const attempts = db.prepare(`SELECT state, tokens, (SELECT COUNT(*) FROM consumption_records WHERE id = 'call:' || a.id) AS records,
      (SELECT total_tokens FROM consumption_records WHERE id = 'call:' || a.id) AS recorded FROM goal_step_attempts a`).all() as GoalAttemptEvidence[];
    const journal = readJournal(lab.journal);
    const problems = compareGoalEvidence(attempts, journal);
    if (count("SELECT COUNT(*) FROM goal_runs WHERE status = 'running'")) problems.push("goal_run_left_open");
    if (count("SELECT COUNT(*) FROM goal_reservations WHERE state = 'open'")) problems.push("goal_reservation_left_open");
    if (count("SELECT COUNT(*) FROM goal_approvals WHERE id NOT IN (SELECT approval_id FROM goal_approval_decisions)")) problems.push("goal_approval_left_open");
    const goals: Record<string, number> = {};
    for (const status of db.prepare("SELECT status FROM goal_runs").pluck().all() as string[]) goals[status] = (goals[status] ?? 0) + 1;
    return { goals, attempts: attempts.length, prompts: journal.filter(({ event }) => event === "goal_prompt").length, problems };
  } finally { db.close(); }
}
