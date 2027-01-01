import { createHash, randomUUID } from "node:crypto";

import { z } from "zod";

import { DirectGitPublisher } from "../adapters/direct-git-publisher.js";
import { withoutCredentials } from "../adapters/git-publisher.js";
import { runProcess } from "../adapters/process-runner.js";
import { formatCommitMessage } from "../core/commit-message.js";
import type { ControlRoomService } from "../core/control-room-service.js";
import type { OutboundActionTarget } from "../core/control-room.js";
import { hasSecret, redactSecrets, sensitivePath } from "../core/coordination-review.js";
import { conflict, statusError } from "../core/errors.js";
import { gitEnvironment } from "../core/git-environment.js";
import type {
  GoalAttention, GoalDeliveryCommit, GoalDeliveryCriterion, GoalDeliveryDiff, GoalDeliveryFile, GoalDeliveryPreview, GoalDeliveryReport, GoalDeliveryResult, GoalDeliveryWorktree
} from "../core/goal-delivery-types.js";
import type { GoalWorktree } from "../core/goal-isolation-types.js";
import type { GoalPlanStore } from "../core/goal-plan-types.js";
import type { GoalRunStore } from "../core/goal-run-types.js";
import { evaluateGoalCriteria } from "../core/goal-state.js";
import type { Goal, GoalStatus, GoalStore } from "../core/goal-types.js";
import { goalFields, invalid } from "../core/goal.js";
import { hasActiveHooks } from "./area-git.js";
import { addedFileDiff, maxDiffChars, readEditable, safeSegments } from "./file-explorer.js";
import { parseNameStatus, parseNumstat, parseStatus } from "./git-output.js";
import type { LocalGoalControls } from "./goal-controls.js";
import type { GoalExecutor } from "./goal-executor.js";
import type { LocalGoalVerifier } from "./goal-verifier.js";
import type { GoalWorktrees } from "./goal-worktrees.js";
import type { LocalGoalService } from "./goals.js";
import { eligible } from "./project-areas.js";

const previewMs = 5 * 60_000;
const maxCommits = 100;
const maxOutputBytes = 4_000_000;
const attentionLimit = 100;
const { id, version } = goalFields;
const target = { directoryId: id, expectedRevision: version };
const requestSchema = z.discriminatedUnion("kind", [
  z.strictObject({ ...target, kind: z.literal("commit"), files: z.array(z.string().min(1).max(4_096)).min(1).max(500),
    title: z.string().trim().min(1).max(300).refine((value) => !/[\r\n\0]/.test(value)), body: z.string().max(10_000).refine((value) => !value.includes("\0")) }),
  z.strictObject({ ...target, kind: z.literal("push") })
]);
const confirmationSchema = z.strictObject({ previewId: z.uuid(), kind: z.enum(["commit", "push"]), fingerprint: z.string().regex(/^[a-f0-9]{64}$/), confirm: z.literal(true) });

function read<T>(schema: z.ZodType<T>, input: unknown): T {
  const result = schema.safeParse(input);
  if (!result.success) throw invalid("Pedido inválido", result.error.issues);
  return result.data;
}
const digest = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
const fold = (path: string) => path.normalize("NFC").toLowerCase();
const short = (text: string, max: number) => text.length > max ? `${text.slice(0, max - 1).trimEnd()}…` : text;
const plain = (text: string) => redactSecrets(text).replace(/[\x00-\x1f\x7f]+/g, " ").trim();
/** Everything thrown from here has a status: the refusals of the publisher were written for the operator, but may quote an address. */
const refusal = (error: unknown) => error instanceof Error && "statusCode" in error ? error
  : conflict(withoutCredentials(error instanceof Error ? error.message : "O Git recusou a operação."));

interface Pending { preview: GoalDeliveryPreview; target: OutboundActionTarget; tip: string | null; expires: number }

export interface LocalGoalDeliveryOptions {
  service: ControlRoomService;
  goals: Pick<LocalGoalService, "get">;
  store: Pick<GoalStore, "listGoals"> & Pick<GoalPlanStore, "getGoalPlan">;
  runs: GoalRunStore;
  executor: Pick<GoalExecutor, "hasActive">;
  verifier: Pick<LocalGoalVerifier, "inspect">;
  controls: Pick<LocalGoalControls, "view">;
  worktrees?: GoalWorktrees | undefined;
  now?: () => Date;
}

/**
 * What to do with a finished goal. Nothing here runs because a goal ended: a commit or a push needs a preview and then the
 * approval of that exact preview, used once. Approvals live in memory, so a restart drops them. It never removes a worktree,
 * and never opens or merges a pull request.
 */
export class LocalGoalDelivery {
  readonly #publisher = new DirectGitPublisher();
  readonly #pending = new Map<string, Pending>();
  constructor(private readonly options: LocalGoalDeliveryOptions) {}

  async report(goalId: string): Promise<GoalDeliveryReport> {
    const { goals, store, runs, worktrees } = this.options;
    const goal = goals.get(goalId);
    const criteria = this.#criteria(goal);
    const steps = store.getGoalPlan(goalId)?.plan.steps ?? [];
    const attempts = runs.listGoalStepAttempts(goalId);
    const sent = attempts.filter(({ state }) => state !== "not_sent");
    const plans = new Map([...new Set(attempts.map(({ planVersion }) => planVersion))].map((plan) => [plan, store.getGoalPlan(goalId, plan)?.plan.steps ?? []]));
    const blockers = this.#blockers(goal, criteria);
    const now = this.#now();
    const found: GoalDeliveryWorktree[] = [];
    for (const { directoryId } of worktrees?.view(goalId) ?? []) found.push(await this.#worktree(goal, criteria, directoryId));
    return {
      goalId, title: goal.definition.title, status: goal.status, revision: goal.revision, generatedAt: now.toISOString(), ready: !blockers.length, blockers,
      progress: { completed: steps.filter(({ status }) => status === "completed").length, total: steps.length }, criteria,
      pending: [...steps.filter(({ status }) => status !== "completed").map(({ title }) => `Etapa não concluída: ${title}`),
        ...criteria.filter(({ state }) => state !== "met").map(({ description }) => `Critério não atendido agora: ${description}`),
        ...(worktrees?.changes(goalId).length ? ["Há mudança externa que não foi aceita na execução."] : [])],
      evidence: attempts.map((item) => ({ attemptId: item.id, planVersion: item.planVersion, stepId: item.stepId,
        title: plans.get(item.planVersion)?.find((step) => step.id === item.stepId)?.title ?? item.stepId, attempt: item.attempt, state: item.state,
        checks: (item.checks?.goal.length ?? 0) + (item.checks?.step.length ?? 0), durationMs: item.durationMs, tokens: item.tokens })),
      duration: { agentMs: sent.reduce((total, { durationMs }) => total + (durationMs ?? 0), 0), complete: sent.every(({ durationMs }) => durationMs !== null),
        runsMs: runs.listGoalRuns(goalId).reduce((total, { startedAt, endedAt }) => total + Math.max(0, (endedAt ? Date.parse(endedAt) : now.getTime()) - Date.parse(startedAt)), 0) },
      usage: goal.usage, worktrees: found
    };
  }

  /** One file against the commit (`pending`), or the commits against the base (`committed`). */
  async diff(goalId: string, directoryId: string, path: string, scope: "pending" | "committed"): Promise<GoalDeliveryDiff> {
    const goal = this.options.goals.get(goalId);
    const worktree = await this.#intact(goalId, directoryId);
    const file = (scope === "pending" ? await this.#uncommitted(goal, worktree) : await this.#between(goal, worktree, worktree.baseCommit, "HEAD")).find((item) => item.path === path);
    if (!file) throw statusError("Arquivo não alterado nesta worktree. Atualize o relatório.", 404);
    if (file.blocked) throw conflict(file.blocked);
    let text = await git(worktree.path, ["diff", "--no-ext-diff", "--no-textconv", "--no-renames", ...(scope === "pending" ? ["HEAD"] : [worktree.baseCommit, "HEAD"]), "--", path]);
    if (!text && scope === "pending" && file.kind === "added") {
      try { text = addedFileDiff(path, readEditable(worktree.path, safeSegments(path), { maxBytes: 512 * 1024, singleLink: true }).content); }
      catch { throw conflict("O arquivo novo não é um texto de até 512 KB. Confira na pasta da worktree."); }
    }
    if (hasSecret(addedText(text))) throw conflict("O diff parece conter um segredo e não é mostrado. Confira na pasta da worktree.");
    return { directoryId, path, scope, diff: text.slice(0, maxDiffChars), truncated: text.length > maxDiffChars };
  }

  /** Changes nothing in the repository. A push also reads its destination, so it uses the network. */
  async preview(goalId: string, input: unknown): Promise<GoalDeliveryPreview> {
    const request = read(requestSchema, input);
    const { directoryId, kind } = request;
    const goal = this.#deliverable(goalId, request.expectedRevision);
    return this.#exclusive(directoryId, async () => {
      const worktree = await this.#intact(goalId, directoryId);
      const files = request.kind === "commit" ? request.files : [];
      const title = request.kind === "commit" ? request.title : "";
      const body = request.kind === "commit" ? request.body.trim() : "";
      if (hasSecret(`${title}\n${body}`)) throw conflict("A mensagem parece conter um segredo. Revise o texto.");
      await assertNoHooks(worktree.path, kind);
      const waiting = await this.#uncommitted(goal, worktree);
      if (new Set(files).size !== files.length || files.some((path) => !waiting.some((item) => item.path === path))) throw conflict("A seleção não corresponde às alterações atuais. Atualize o relatório.");
      const refused = waiting.find((item) => item.blocked && files.includes(item.path));
      if (refused) throw conflict(`${refused.path}: ${refused.blocked}`);

      const state = await this.#publisher.inspect(worktree.path, kind === "commit" ? files : undefined);
      if (state.branch !== worktree.branch) throw conflict("A worktree saiu da branch da meta.");
      const { head, tree, remoteFingerprint } = state.snapshot;
      const outbound: OutboundActionTarget = { directoryId, directoryName: this.#directoryName(goal, directoryId), branch: state.branch, remote: state.remote,
        files, changedFiles: files.length, commitsAhead: 0, direct: state.snapshot };
      let tip: string | null = null;
      let commits: GoalDeliveryCommit[] = [];
      let content = "";
      if (kind === "commit") content = await this.#inspected(goal, worktree, head, tree!, files);
      else {
        commits = await this.#commits(worktree);
        if (!commits.length) throw conflict("Não há commit da meta para enviar. Crie o commit antes.");
        await this.#checkCommits(goal, worktree, head);
        await assertSingleOrigin(worktree.path);
        tip = (await this.#publisher.projectPushPlan(outbound)).tip;
        // Commits of the operator that never left this computer are not part of what the goal delivers.
        const unpublished = await git(worktree.path, ["rev-list", "--count", worktree.baseCommit, "--not", ...(tip ? [tip] : []), "--remotes=origin"]);
        if (Number(unpublished) !== 0) throw conflict("A meta partiu de commits que não constam no origin, e o push os enviaria junto. Publique a base ou envie manualmente.");
        if (tip) commits = await this.#commits(worktree, tip);
      }
      const base = { kind, goalId, goalRevision: goal.revision, directoryId, branch: state.branch, head, tree, remote: state.remote, newBranch: kind === "push" && !tip, files, title, body, commits };
      const now = this.#now().getTime();
      const preview: GoalDeliveryPreview = { ...base, id: randomUUID(), leftOut: waiting.length - files.length,
        fingerprint: digest([base, remoteFingerprint, tip, content]), expiresAt: new Date(now + previewMs).toISOString() };
      // Only the latest preview of a folder can be approved.
      for (const [known, item] of this.#pending) if (item.expires <= now || item.preview.goalId === goalId && item.preview.directoryId === directoryId) this.#pending.delete(known);
      this.#pending.set(preview.id, { preview, target: outbound, tip, expires: now + previewMs });
      return preview;
    });
  }

  /** The approval of one operation. Whatever the outcome, trying again needs another preview. */
  async confirm(goalId: string, input: unknown): Promise<GoalDeliveryResult> {
    const { previewId, kind, fingerprint } = read(confirmationSchema, input);
    const item = this.#pending.get(previewId);
    if (!item || item.preview.goalId !== goalId || item.preview.kind !== kind || item.preview.fingerprint !== fingerprint || item.expires <= this.#now().getTime()) {
      throw conflict("Esta aprovação não corresponde a uma prévia válida. Gere e revise outra.");
    }
    this.#pending.delete(previewId);
    const { preview, target: outbound, tip } = item;
    const { directoryId, goalRevision, branch, head, files } = preview;
    return this.#exclusive(directoryId, async () => {
      const verify = async () => {
        const goal = this.#deliverable(goalId, goalRevision);
        const worktree = await this.#intact(goalId, directoryId);
        await assertNoHooks(worktree.path, kind);
        return { goal, worktree };
      };
      const { goal, worktree } = await verify();
      // The publisher compares the branch, the commit, the destination and the content again before writing.
      const beforeWrite = async () => { await verify(); };
      if (kind === "commit") {
        await this.#inspected(goal, worktree, head, preview.tree!, files);
        const commit = await this.#publisher.commit(outbound, [preview.title, preview.body].filter(Boolean).join("\n\n"), beforeWrite);
        return { kind, commit, branch, message: `Commit ${commit} criado em ${branch}. Nada foi enviado.` };
      }
      await assertSingleOrigin(worktree.path);
      return { kind, commit: head, branch, message: await this.#publisher.pushProject(outbound, tip, beforeWrite) };
    });
  }

  /** Goals waiting for the operator. A delivered goal leaves the list when it is archived. */
  attention(): GoalAttention[] {
    const { store, runs, controls, worktrees } = this.options;
    const statuses: GoalStatus[] = ["waiting_approval", "running", "paused", "blocked", "completed"];
    return store.listGoals({ statuses, limit: attentionLimit }).flatMap((goal): GoalAttention[] => {
      const base = { goalId: goal.id, projectId: goal.definition.projectId, title: goal.definition.title, at: goal.statusChangedAt };
      const item = (reason: GoalAttention["reason"], fact: string, key = goal.statusChangedAt) => [{ ...base, reason, fact, key: `${goal.id}:${reason}:${key}` }];
      if (goal.status === "waiting_approval") return item("plan", "O plano espera a sua aprovação");
      if (goal.status === "completed") return worktrees?.view(goal.id).length ? item("delivery", "Concluída. Confira a entrega e arquive a meta ao terminar") : [];
      const approvals = runs.listGoalApprovals(goal.id).filter(({ outcome }) => outcome === null);
      if (approvals.length) return item("approval", `${approvals.length} ação(ões) do agente esperam a sua decisão`, approvals.map((approval) => approval.id).join());
      if (goal.status === "running") return [];
      const { decisions } = controls.view(goal.id);
      return decisions.length ? item("decision", `${decisions.length} critério(s) esperam a sua conferência`) : item("stopped", goal.statusReason ?? "A meta está parada");
    });
  }

  #now(): Date { return this.options.now?.() ?? new Date(); }

  /** Registered folders may share a repository, so nothing else may be publishing or preparing in it. */
  async #exclusive<T>(directoryId: string, work: () => Promise<T>): Promise<T> {
    try { return await this.options.service.store.withProjectPublication(directoryId, work); }
    catch (error) { throw refusal(error); }
  }

  #deliverable(goalId: string, expectedRevision: number): Goal {
    const goal = this.options.goals.get(goalId);
    if (goal.revision !== expectedRevision) throw conflict("A meta mudou. Recarregue antes de continuar.");
    const [blocker] = this.#blockers(goal, this.#criteria(goal));
    if (blocker) throw conflict(blocker);
    return goal;
  }

  #blockers(goal: Goal, criteria: readonly GoalDeliveryCriterion[]): string[] {
    return [
      ...(goal.status === "completed" ? [] : ["A entrega pelo Eleazar exige uma meta concluída. O trabalho parcial fica na worktree, para você tratar manualmente."]),
      ...(this.options.executor.hasActive(goal.id) ? ["A execução desta meta ainda está terminando."] : []),
      ...(criteria.every(({ state }) => state === "met") ? [] : ["A conferência final não confirmou todos os critérios."])
    ];
  }

  /** Observed again by the host, with the decisions already recorded by the operator. The text of an agent never counts. */
  #criteria(goal: Goal): GoalDeliveryCriterion[] {
    const { runs, verifier } = this.options;
    const since = this.#now().toISOString();
    const found = verifier.inspect({ goal, planVersion: runs.listGoalRuns(goal.id).at(-1)?.planVersion ?? 0, step: null, attempt: null });
    const states = evaluateGoalCriteria(goal, found.flatMap(({ check }) => check ?? []), { since, until: this.#now().toISOString(), humanSince: goal.createdAt });
    return found.map(({ criterion, check, hostIssue }) => ({ criterionId: criterion.id, description: criterion.description, kind: criterion.kind, hostIssue, current: check,
      state: states.find(({ criterionId }) => criterionId === criterion.id)?.state ?? "missing", recorded: goal.completion?.checks.find(({ criterionId }) => criterionId === criterion.id) ?? null }));
  }

  async #intact(goalId: string, directoryId: string): Promise<GoalWorktree> {
    if (!this.options.worktrees) throw conflict("As worktrees não estão configuradas neste host.");
    return this.options.worktrees.intact(goalId, directoryId);
  }

  #directoryName({ definition }: Goal, directoryId: string): string {
    return this.options.service.getProject(definition.projectId)?.directories.find((item) => item.id === directoryId)?.name ?? "Pasta indisponível";
  }

  async #worktree(goal: Goal, criteria: readonly GoalDeliveryCriterion[], directoryId: string): Promise<GoalDeliveryWorktree> {
    const { worktrees } = this.options;
    const { path, branch, baseCommit } = worktrees!.view(goal.id).find((item) => item.directoryId === directoryId)!;
    const result: GoalDeliveryWorktree = { directoryId, name: this.#directoryName(goal, directoryId), path, branch, baseCommit, head: null, remote: null, pending: [], committed: [], commits: [],
      changedSinceGoal: null, message: this.#message(goal, branch, []), pullRequest: this.#pullRequest(goal, criteria, branch, null, []), issue: null };
    try {
      const worktree = await this.#intact(goal.id, directoryId);
      result.pending = await this.#uncommitted(goal, worktree);
      result.committed = await this.#between(goal, worktree, baseCommit, "HEAD");
      result.commits = await this.#commits(worktree);
      result.changedSinceGoal = await worktrees!.matchesRecord(worktree).then((same) => same === null ? null : !same);
      result.message = this.#message(goal, branch, result.pending.map((file) => file.path));
      // Last, because its refusals are about delivering, and the rest was already read.
      const { snapshot, remote } = await this.#publisher.inspect(worktree.path);
      result.head = snapshot.head;
      result.remote = remote;
      result.pullRequest = this.#pullRequest(goal, criteria, branch, remote, [...new Set([...result.committed, ...result.pending].filter((file) => !file.blocked).map((file) => file.path))]);
    } catch (error) { result.issue = refusal(error).message; }
    return result;
  }

  /** Written by the host from the plan and the names of the files. No model is asked. */
  #message(goal: Goal, branch: string, files: readonly string[]): { title: string; body: string } {
    const every = (pattern: RegExp) => files.length > 0 && files.every((path) => pattern.test(path));
    const steps = this.options.store.getGoalPlan(goal.id)?.plan.steps ?? [];
    return formatCommitMessage({
      type: every(/\.(?:md|mdx|txt|rst)$/i) ? "docs" : every(/(?:^|\/)tests?\/|\.(?:test|spec)\.[^/]+$/i) ? "test" : "feat", scope: "",
      summary: short(plain(goal.definition.title), 160) || "Entrega da meta",
      details: steps.filter(({ status }) => status === "completed").slice(0, 12).flatMap(({ title }) => short(plain(title), 300) || [])
    }, branch, this.#now());
  }

  #pullRequest(goal: Goal, criteria: readonly GoalDeliveryCriterion[], branch: string, remote: string | null, files: readonly string[]): GoalDeliveryWorktree["pullRequest"] {
    const repository = remote && /^(?:https:\/\/github\.com\/|ssh:\/\/git@github\.com\/|ssh:\/\/github\.com\/|git@github\.com:)([\w.-]+)\/([\w.-]+?)(?:\.git)?\/?$/i.exec(remote);
    return {
      title: short(plain(goal.definition.title), 200) || "Entrega da meta",
      body: ["## Objetivo", "", redactSecrets(goal.definition.objective).trim(), "", "## Critérios", "",
        ...criteria.map(({ description, state, kind, hostIssue }) => `- [${state === "met" ? "x" : " "}] ${plain(description)} (${kind === "operator_review" || hostIssue ? "conferência humana" : "conferido pelo host"})`),
        "", "## Arquivos", "", ...files.slice(0, 50).map((path) => `- \`${path.replaceAll("`", "'")}\``), ...(files.length > 50 ? [`- e mais ${files.length - 50}`] : []),
        "", "Testes e builds não foram executados pelo Eleazar."].join("\n"),
      url: repository ? `https://github.com/${repository[1]}/${repository[2]}/pull/new/${branch.split("/").map(encodeURIComponent).join("/")}` : null
    };
  }

  async #uncommitted(goal: Goal, worktree: GoalWorktree): Promise<GoalDeliveryFile[]> {
    const status = parseStatus(await git(worktree.path, ["status", "--porcelain=v1", "-z", "--untracked-files=all", "--no-renames"]));
    const counts = parseNumstat(await git(worktree.path, ["diff", "--no-ext-diff", "--no-textconv", "--no-renames", "--numstat", "-z", "HEAD", "--"]));
    return [...status].map(([path, code]) => ({ path, kind: code === "??" || code.includes("A") ? "added" : code.includes("D") ? "deleted" : "modified",
      additions: counts.get(path)?.additions ?? null, deletions: counts.get(path)?.deletions ?? null, blocked: this.#blocked(goal, worktree.directoryId, path) }));
  }

  async #between(goal: Goal, worktree: GoalWorktree, from: string, to: string): Promise<GoalDeliveryFile[]> {
    const range = ["diff", "--no-ext-diff", "--no-textconv", "--no-renames"];
    const counts = parseNumstat(await git(worktree.path, [...range, "--numstat", "-z", from, to, "--"]));
    return parseNameStatus(await git(worktree.path, [...range, "--name-status", "-z", from, to, "--"])).map(({ path, kind }) => ({ path,
      kind: kind === "added" || kind === "deleted" ? kind : "modified", additions: counts.get(path)?.additions ?? null, deletions: counts.get(path)?.deletions ?? null,
      blocked: this.#blocked(goal, worktree.directoryId, path) }));
  }

  /** Newest first. */
  async #commits(worktree: GoalWorktree, after = worktree.baseCommit): Promise<GoalDeliveryCommit[]> {
    const log = await git(worktree.path, ["log", "-z", "--no-show-signature", `--max-count=${maxCommits + 1}`, "--format=%H%x09%s", `${after}..HEAD`, "--"]);
    return log.split("\0").filter(Boolean).map((entry) => { const [hash = "", ...subject] = entry.trim().split("\t"); return { hash, subject: redactSecrets(subject.join(" ")) }; });
  }

  /** Every commit on its own: a secret removed by a later one would still be sent. */
  async #checkCommits(goal: Goal, worktree: GoalWorktree, head: string): Promise<void> {
    const rows = (await git(worktree.path, ["rev-list", "--parents", "--reverse", `--max-count=${maxCommits + 1}`, `${worktree.baseCommit}..${head}`])).trim().split(/\r?\n/).filter(Boolean);
    if (rows.length > maxCommits) throw conflict(`A branch tem mais de ${maxCommits} commits. Envie manualmente.`);
    let previous = worktree.baseCommit;
    for (const row of rows) {
      const [commit = "", parent, ...others] = row.trim().split(" ");
      if (parent !== previous || others.length) throw conflict("A branch da meta tem merge ou histórico não linear. Envie manualmente.");
      if (hasSecret(await git(worktree.path, ["show", "--no-patch", "--no-show-signature", "--format=%B", commit]))) throw conflict("A mensagem de um commit parece conter um segredo. Nada foi enviado.");
      await this.#inspected(goal, worktree, parent, commit);
      previous = commit;
    }
  }

  /** Checks both sides of every change by its objects, not by the folder. Returns the digest of the diff. */
  async #inspected(goal: Goal, worktree: GoalWorktree, from: string, to: string, files?: readonly string[]): Promise<string> {
    const raw = (await git(worktree.path, ["diff-tree", "--no-commit-id", "--no-renames", "--raw", "-r", "-z", from, to, "--"])).split("\0").filter(Boolean);
    const paths: string[] = [];
    for (let index = 0; index < raw.length; index += 2) {
      const path = raw[index + 1];
      if (!path || !/^:(?:000000|100644|100755) (?:000000|100644|100755) [a-f0-9]+ [a-f0-9]+ [AMD]$/.test(raw[index]!)) throw conflict("Há link simbólico, submódulo ou tipo de arquivo que não pode ser entregue por aqui. Use o Git manualmente.");
      const blocked = this.#blocked(goal, worktree.directoryId, path);
      if (blocked) throw conflict(`${path}: ${blocked}`);
      paths.push(path);
    }
    if (files && (paths.length !== files.length || paths.some((path) => !files.includes(path)))) throw conflict("Parte da seleção não muda o commit, como em diferenças só de fim de linha. Revise a seleção.");
    const patch = await git(worktree.path, ["diff", "--no-ext-diff", "--no-textconv", "--no-renames", from, to, "--"]);
    if (hasSecret(addedText(patch))) throw conflict("O conteúdo parece conter um segredo. Nada foi gravado nem enviado. Confira os arquivos na worktree.");
    return digest(patch);
  }

  #blocked({ definition }: Goal, directoryId: string, path: string): string | null {
    let parts: string[];
    try { parts = safeSegments(path); } catch { return "O nome do arquivo não é seguro neste sistema."; }
    if (parts.join("/") !== path) return "O nome do arquivo não é seguro neste sistema.";
    if (parts.some((part) => !eligible(part)) || sensitivePath(path)) return "Caminho reservado: oculto, de build ou de credenciais. Trate manualmente.";
    if (!definition.areaIds.length) return null;
    const inside = this.options.service.store.listAreas(definition.projectId).some((area) => definition.areaIds.includes(area.id) && area.directoryId === directoryId && fold(path).startsWith(`${fold(area.path)}/`));
    return inside ? null : "Fora das Áreas da meta. Trate manualmente.";
  }
}

/** Only what the change adds, without the marks of the diff, which would hide a line from the patterns. */
const addedText = (patch: string) => patch.split("\n").filter((line) => line.startsWith("+") && !line.startsWith("+++ ")).map((line) => line.slice(1)).join("\n");

/** The operation would skip them, so whoever depends on hooks delivers manually. */
async function assertNoHooks(path: string, kind: "commit" | "push"): Promise<void> {
  const folder = (await git(path, ["rev-parse", "--path-format=absolute", "--git-path", "hooks"])).trim();
  if (!folder || /[\r\n]/.test(folder)) throw conflict("Não foi possível conferir os hooks do repositório.");
  if (hasActiveHooks(folder, kind)) throw conflict(`O repositório tem hooks de ${kind} ativos, que não são executados nem ignorados aqui. Faça o ${kind} manualmente na worktree.`);
}

/** With another address to send, what is known about `origin` says nothing about the destination. */
async function assertSingleOrigin(path: string): Promise<void> {
  const [fetching, pushing] = [await git(path, ["remote", "get-url", "--all", "origin"]), await git(path, ["remote", "get-url", "--push", "--all", "origin"])];
  if (fetching !== pushing) throw conflict("O origin lê e envia para endereços diferentes. Envie manualmente.");
}

/** Reads only: no hook, no lock, no network and no program configured by the repository to show differences. */
async function git(cwd: string, args: readonly string[]): Promise<string> {
  const failed = () => conflict("O Git não conseguiu ler a worktree da meta com segurança. Confira a pasta manualmente.");
  const result = await runProcess("git", ["--no-optional-locks", "--no-replace-objects", "--literal-pathspecs", "-c", "core.fsmonitor=false", ...args], {
    cwd, timeoutMs: 60_000, maxOutputBytes, env: { ...gitEnvironment(), GIT_TERMINAL_PROMPT: "0", GIT_NO_LAZY_FETCH: "1", GIT_ALLOW_PROTOCOL: "" }
  }).catch(() => { throw failed(); });
  if (result.exitCode !== 0 || result.timedOut) throw failed();
  return result.stdout;
}
