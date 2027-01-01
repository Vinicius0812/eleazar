import { lstatSync } from "node:fs";
import { isAbsolute, join, relative, sep } from "node:path";

import type { AgentPermissionRequest, AgentUpdate, AgentWriteReviewRequest } from "../core/contracts.js";
import { hasSecret, sensitivePath } from "../core/coordination-review.js";
import type {
  GoalActionApprovals, GoalActionAudit, GoalActionCode, GoalActionContext, GoalActionRecord, GoalWorktree, GoalWriteAction
} from "../core/goal-isolation-types.js";
import { safeSegments } from "./file-explorer.js";
import { authorizedResults, plainPath, readState } from "./goal-write-content.js";
import { changedPaths, GoalIsolationError, type GoalWorktrees, type WorktreeSnapshot } from "./goal-worktrees.js";
import { eligible } from "./project-areas.js";

const fold = (path: string) => path.normalize("NFC").toLowerCase();
const slashes = (path: string) => path.split(sep).join("/");
/** Records of each kind kept for one attempt. The last one tells that there was more. */
const maxRecords = 200;
const lostText = "O isolamento da meta foi perdido, e o turno foi interrompido. O trabalho parcial foi mantido.";
const contentText = "Um arquivo ficou diferente do que você autorizou, e o turno foi interrompido. Nada foi desfeito; confira os arquivos antes de repetir.";

type Refusal = { code: GoalActionCode; reason: string };
/** Hashes only. `results` are the contents the file may have once the approved writes are done. */
interface Content { base: string; results: ReadonlySet<string> }
interface Grant extends Content { key: string }
type Entry = Omit<GoalActionRecord, keyof GoalActionContext | "at">;

export interface GoalStepWritesOptions {
  context: GoalActionContext;
  /** Folder of the step. */
  root: string;
  /** Destinations approved in the plan, relative to `root`. Empty: the step only reads. */
  targets: readonly string[];
  /** Null only for a step that reads the original folder. */
  worktree: GoalWorktree | null;
  worktrees: Pick<GoalWorktrees, "snapshot" | "observed"> | undefined;
  approvals: GoalActionApprovals | undefined;
  audit: GoalActionAudit | undefined;
  /** Throws when the goal, its approval, the policy or the folder of the step is no longer the same. */
  assertCurrent: () => void;
  signal: AbortSignal;
}

/**
 * The host side of the actions of one turn. The adapter already resolved the policy and the physical path; here the action
 * is compared with the destinations of the plan, and the checkout at the end with what was authorized.
 */
export class GoalStepWrites {
  /** Relative to the worktree, with the first action released for each file. */
  readonly #authorized = new Map<string, GoalWriteAction>();
  /** Tool calls released by the operator and not used yet. */
  readonly #granted = new Map<string, Grant>();
  /** Tool calls that already used their release, with the file relative to `root`. */
  readonly #used = new Map<string, string>();
  /** Files whose last write was approved by the operator. A write released by the policy has no content to compare. */
  readonly #contents = new Map<string, Content>();
  /** Files whose difference is already on record. */
  readonly #diverged = new Set<string>();
  /** Why the turn was interrupted from here. */
  #stopped: string | null = null;
  /** Ends whatever still waits for the operator when the turn is over, even if nobody interrupted it. */
  readonly #ended = new AbortController();
  /** Ends the turn itself. */
  readonly #lost = new AbortController();
  #before: WorktreeSnapshot | null = null;
  #refusals = 0;
  #unrecorded = false;
  constructor(private readonly options: GoalStepWritesOptions) {}

  /** The one for the adapter: also aborts when the isolation is lost. */
  get signal(): AbortSignal { return AbortSignal.any([this.options.signal, this.#lost.signal]); }

  /** Right before sending. */
  async open(): Promise<void> {
    const { worktree, worktrees, context } = this.options;
    if (!worktree || !worktrees) return;
    const before = await worktrees.snapshot(worktree);
    // Without this reference a later change could not be told apart, so a failure here also refuses the send.
    worktrees.observed(worktree, context, "before_send", before);
    this.#before = before;
  }

  /** Call it with what a check of the scope threw. Only a lost isolation ends the turn; anything else just refuses the action. */
  scopeFailed(error: unknown): void {
    if (!(error instanceof GoalIsolationError) || this.#lost.signal.aborted) return;
    this.#stopped = lostText;
    this.#lost.abort();
    this.#try({ toolCallId: null, action: "unknown", path: null, decision: "unexpected", code: "isolation_lost", reason: lostText });
  }

  read(path: string): string | null {
    return this.#readIssue(path)?.reason ?? null;
  }

  guard({ toolCallId, path }: { toolCallId: string; path: string }, stage: "check" | "approve"): string | null {
    if (this.#stopped !== null) return this.#stopped;
    const issue = this.#writeIssue(path);
    if (issue) return issue.reason;
    if (stage === "approve") {
      const local = slashes(relative(this.options.root, path));
      const action = this.#action(local);
      const key = this.#key(local);
      const grant = this.#granted.get(toolCallId);
      this.#granted.delete(toolCallId);
      if (!grant && this.#used.has(toolCallId)) return "A aprovação valia para uma única escrita.";
      if (grant && grant.key !== key) return "A aprovação era para outro arquivo.";
      const previous = this.#contents.get(key);
      if (grant || previous) {
        const current = readState(this.options.root, local)?.hash ?? null;
        // Without a content to compare, a write released by the policy explains any change.
        if (previous ? !explains(previous, current) : !this.#authorized.has(key) && current !== grant!.base) {
          this.#diverge(local, action);
          return contentText;
        }
        if (grant && current !== grant.base) return "O arquivo mudou depois da aprovação.";
      }
      const operator = grant !== undefined;
      try {
        this.#record({ toolCallId, action, path: local, decision: "authorized", code: operator ? "operator" : "policy",
          reason: operator ? "Escrita permitida uma vez pelo operador, na worktree da meta." : "Escrita autorizada pela política, na worktree da meta." });
      } catch { return "A autorização não pôde ser registrada."; }
      if (grant) {
        // What was authorized before is still valid if this write fails, or if the earlier one has not been done yet.
        const kept = previous && previous.base === grant.base ? previous.results : this.#authorized.has(key) ? [grant.base] : [];
        this.#contents.set(key, { base: grant.base, results: new Set([...kept, ...grant.results]) });
        this.#used.set(toolCallId, local);
      } else this.#contents.delete(key);
      if (!this.#authorized.has(key)) this.#authorized.set(key, action);
    }
    return null;
  }

  /** Whatever the policy leaves for the operator. Without the port of approvals it is always refused. */
  async permission({ toolCallId, toolKind, locations, options, change }: AgentPermissionRequest & Partial<Pick<AgentWriteReviewRequest, "change">>): Promise<string | null> {
    const { approvals, context, assertCurrent } = this.options;
    const signal = AbortSignal.any([this.signal, this.#ended.signal]);
    const path = locations?.length === 1 ? locations[0]! : null;
    const local = path === null ? null : this.#local(path);
    const refuse = (code: GoalActionCode, reason: string) => {
      this.#refused({ toolCallId, action: toolKind === "read" ? "read" : local === null ? "unknown" : this.#action(local), path: local, code, reason });
      return null;
    };
    if (!approvals) return refuse("not_approved", "A ação exige uma aprovação pontual, que ainda não está disponível.");
    if (toolKind !== "edit" || path === null) return refuse("tool", "A ação não pode ser aprovada nesta etapa.");
    const issue = this.#writeIssue(path);
    if (issue || local === null) return refuse(issue?.code ?? "out_of_scope", "A ação não pode ser aprovada nesta etapa.");
    const once = options.filter(({ kind }) => kind === "allow_once");
    if (once.length !== 1) return refuse("tool", "O agente não oferece uma permissão única e temporária.");
    const action = this.#action(local);
    const { root, worktree, worktrees } = this.options;
    const key = this.#key(local);
    const divergent = () => {
      this.#diverge(local, action);
      return refuse("content", contentText);
    };
    const before = readState(root, local);
    const known = this.#contents.get(key);
    if (known && !explains(known, before?.hash ?? null)) return divergent();
    // Asking about something that cannot be checked afterwards would promise more than the host can do.
    const results = before && change ? authorizedResults(before, change) : null;
    if (!before || !results) return refuse("content", "O resultado desta escrita não pode ser conferido pelo Eleazar.");
    let approved = false;
    try { approved = await approvals.decide({ ...context, toolCallId, action, path: local, ...(change ? { change } : {}) }, signal) === true; } catch { /* no decision */ }
    if (!approved || signal.aborted) return refuse("not_approved", "A ação não foi aprovada.");
    // Also finds a change made before the question, which the operator would otherwise approve without knowing.
    let now: WorktreeSnapshot;
    try { now = await worktrees!.snapshot(worktree!); } catch (error) {
      this.scopeFailed(error);
      return refuse("changed", "A worktree não pôde ser conferida depois da espera.");
    }
    if (signal.aborted) return refuse("not_approved", "A ação não foi aprovada.");
    // The decision was about the state before the wait. The adapter still compares the file itself after this.
    try { assertCurrent(); } catch { return refuse("changed", "A meta, a política ou a pasta mudou durante a espera."); }
    if (this.#writeIssue(path)) return refuse("changed", "O arquivo mudou durante a espera.");
    const current = readState(root, local)?.hash ?? null;
    const latest = this.#contents.get(key);
    const undue = !this.#authorized.has(key) && changedPaths(this.#before!, now).some((item) => fold(item) === key);
    if (undue || (latest ? !explains(latest, current) : !this.#authorized.has(key) && current !== before.hash)) return divergent();
    // Another write that was authorized meanwhile. This one was decided about the older content.
    if (current !== before.hash) return refuse("changed", "O arquivo mudou durante a espera.");
    this.#granted.set(toolCallId, { key, base: before.hash, results: new Set(results) });
    return once[0]!.id;
  }

  /** Keeps what the adapter refused by itself, and checks an approved write as soon as the agent says that it is done. */
  update({ kind, payload }: AgentUpdate): void {
    if ((kind === "tool_call" || kind === "tool_call_update") && payload.status === "completed") {
      const local = this.#used.get(String(payload.toolCallId));
      const content = local === undefined ? undefined : this.#contents.get(this.#key(local));
      if (content && !explains(content, readState(this.options.root, local!)?.hash ?? null)) this.#diverge(local!, this.#authorized.get(this.#key(local!))!);
      return;
    }
    if (kind !== "permission_auto_decision" || payload.decision !== "denied") return;
    const [path] = Array.isArray(payload.locations) ? payload.locations as unknown[] : [];
    const known = typeof path === "string" && isAbsolute(path) ? path : null;
    const local = known === null ? null : this.#local(known);
    const reads = payload.toolName === "Read";
    const writes = payload.toolName === "Edit" || payload.toolName === "Write";
    const issue = known === null ? null : reads ? this.#readIssue(known) : writes ? this.#writeIssue(known) : null;
    const reason = String(payload.reason).slice(0, 300);
    this.#refused({ toolCallId: String(payload.toolCallId), path: local, reason: hasSecret(reason) ? "Ação recusada." : reason,
      code: !reads && !writes ? "tool" : issue?.code ?? "policy", action: reads ? "read" : writes && local !== null ? this.#action(local) : "unknown" });
  }

  /** After the turn, whatever its outcome. The files stay as they are; a text is the reason not to trust the result. */
  async finish(): Promise<string | null> {
    this.#ended.abort();
    const { worktree, worktrees } = this.options;
    const unrecorded = () => this.#unrecorded ? "A auditoria das ações não pôde ser gravada por completo. Confira os arquivos antes de repetir." : null;
    if (!worktree || !worktrees || !this.#before) return unrecorded();
    let after: WorktreeSnapshot;
    try { after = await worktrees.snapshot(worktree); }
    catch (error) {
      this.scopeFailed(error);
      return "O isolamento da meta não pôde ser confirmado depois do turno. O trabalho parcial foi mantido.";
    }
    // Not recorded: the reference stays the one from before the send, and going on asks the operator.
    try { worktrees.observed(worktree, this.options.context, "after_send", after); } catch { /* the next check finds the difference */ }
    let undue = 0;
    for (const path of changedPaths(this.#before, after)) {
      const key = fold(path);
      if (this.#diverged.has(key)) continue;
      const allowed = this.#authorized.get(key);
      const missing = path !== "" && !lstatSync(join(worktree.path, path), { throwIfNoEntry: false });
      const content = this.#contents.get(key);
      const different = allowed !== undefined && !missing && content !== undefined && !content.results.has(readState(worktree.path, path)?.hash ?? "");
      // No tool of the agent deletes, so a file that is gone was removed by something else.
      if (allowed && !missing && !different) {
        this.#try({ toolCallId: null, action: allowed, path: shown(path), decision: "applied", code: "observed",
          reason: allowed === "create" ? "Arquivo criado na worktree." : "Arquivo editado na worktree." });
        continue;
      }
      undue += 1;
      if (undue > maxRecords) continue;
      if (undue === maxRecords) {
        this.#try({ toolCallId: null, action: "unknown", path: null, decision: "unexpected", code: "limit", reason: "Há mais mudanças inesperadas do que o histórico guarda por tentativa." });
      } else if (different) {
        this.#try({ toolCallId: null, action: allowed, path: shown(path), decision: "unexpected", code: "content", reason: "O conteúdo final não é o autorizado, ou não pôde ser conferido." });
      } else if (path === "") {
        this.#try({ toolCallId: null, action: "unknown", path: null, decision: "unexpected", code: "commit", reason: "O commit da worktree mudou durante o turno." });
      } else {
        const visible = shown(path);
        this.#try({ toolCallId: null, action: missing ? "delete" : this.#before.has(path) ? "edit" : "unknown", path: visible, decision: "unexpected",
          code: visible === null ? "protected" : "observed", reason: missing ? "Arquivo removido sem autorização do Eleazar." : "Arquivo alterado sem autorização do Eleazar." });
      }
    }
    // Restoring the checkout during the turn does not prove what happened meanwhile.
    if (this.#stopped !== null) return this.#stopped;
    return undue ? `A worktree mudou em ${undue} ponto(s) sem autorização do Eleazar. Nada foi desfeito; confira os arquivos antes de repetir.` : unrecorded();
  }

  #readIssue(path: string): Refusal | null {
    const local = this.#local(path);
    return local === null || sensitivePath(local)
      ? { code: this.#outside(path) ? "out_of_scope" : "protected", reason: "O arquivo costuma guardar segredos ou está fora da etapa." } : null;
  }

  #writeIssue(path: string): Refusal | null {
    const { targets, worktree, root } = this.options;
    if (!targets.length) return { code: "read_only", reason: "Esta etapa é somente de leitura." };
    if (!worktree || !this.#before) return { code: "policy", reason: "A escrita exige a worktree da meta." };
    const local = this.#local(path);
    if (local === null || sensitivePath(local)) return { code: this.#outside(path) ? "out_of_scope" : "protected", reason: "O caminho é reservado ou está fora da etapa." };
    if (!targets.some((target) => target === "." || fold(`${local}/`).startsWith(`${fold(target)}/`))) {
      return { code: "out_of_scope", reason: "O caminho está fora dos destinos aprovados no plano." };
    }
    if (outsideOf(worktree.path, path) || root === path) return { code: "out_of_scope", reason: "O caminho está fora da worktree da meta." };
    return plainPath(root, local) ? null : { code: "link", reason: "O caminho passa por um vínculo ou não é um arquivo comum." };
  }

  #outside(path: string): boolean { return outsideOf(this.options.root, path); }

  /** Relative path with safe and visible names only. */
  #local(path: string): string | null {
    const local = relative(this.options.root, path);
    return !local || isAbsolute(local) ? null : visiblePath(local);
  }

  /** Of a file of the step, relative to the worktree. */
  #key(local: string): string {
    return fold(slashes(relative(this.options.worktree!.path, join(this.options.root, local))));
  }

  /** The file has a content that nobody authorized. Ends the turn, and keeps the file as it is. */
  #diverge(local: string, action: GoalWriteAction): void {
    const key = this.#key(local);
    if (this.#diverged.has(key)) return;
    this.#diverged.add(key);
    this.#stopped ??= contentText;
    this.#lost.abort();
    this.#try({ toolCallId: null, action, path: shown(relative(this.options.worktree!.path, join(this.options.root, local))), decision: "unexpected", code: "content",
      reason: "O conteúdo do arquivo mudou sem corresponder ao autorizado." });
  }

  #action(local: string): GoalWriteAction {
    return lstatSync(join(this.options.root, ...local.split("/")), { throwIfNoEntry: false }) ? "edit" : "create";
  }

  #record({ toolCallId, path, ...entry }: Entry): void {
    this.options.audit?.({ ...this.options.context, ...entry, at: new Date().toISOString(),
      // Both may come from the agent.
      toolCallId: toolCallId !== null && /^[\w.:-]{1,200}$/.test(toolCallId) && !hasSecret(toolCallId) ? toolCallId : null,
      path: path === null ? null : safeToShow(path) });
  }
  /** What already happened cannot be refused, so a failure to record it only makes the result untrusted. */
  #try(entry: Entry): void {
    try { this.#record(entry); } catch { this.#unrecorded = true; }
  }
  /** A refusal stands even when it cannot be recorded. */
  #refused(entry: Omit<Entry, "decision">): void {
    this.#refusals += 1;
    if (this.#refusals > maxRecords) return;
    this.#try(this.#refusals < maxRecords ? { ...entry, decision: "refused" }
      : { toolCallId: null, action: "unknown", path: null, decision: "refused", code: "limit", reason: "Há mais recusas do que o histórico guarda por tentativa." });
  }
}

/** The approved write is done, or has not been done yet. */
const explains = ({ base, results }: Content, current: string | null) => current !== null && (current === base || results.has(current));

function outsideOf(root: string, path: string): boolean {
  const inside = relative(root, path);
  return !inside || isAbsolute(inside) || inside.split(sep)[0] === "..";
}

function visiblePath(path: string): string | null {
  try {
    const parts = safeSegments(slashes(path));
    return parts.every((part) => eligible(part) && !/~\d+(?:\.|$)/.test(part)) ? parts.join("/") : null;
  } catch { return null; }
}
const safeToShow = (path: string) => sensitivePath(path) || hasSecret(path) || path.length > 1_000 ? null : path;
/** Of what Git listed, relative to the worktree. */
function shown(path: string): string | null {
  const visible = visiblePath(path);
  return visible === null ? null : safeToShow(visible);
}
