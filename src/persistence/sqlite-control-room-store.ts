import { randomUUID } from "node:crypto";
import { mkdirSync, realpathSync } from "node:fs";
import { basename, dirname, resolve, sep } from "node:path";

import Database from "better-sqlite3";

import type {
  ControlRoomSnapshot,
  ControlRoomStore,
  ControlRoomTask,
  DelegationDecision,
  ExecutionHistoryPage,
  ExecutionHistoryQuery,
  ExecutionSummary,
  ExecutionLog,
  ExecutionFileChange,
  ExecutionEvent,
  ExecutionPermission,
  LocalProject,
  LocalProjectDirectory,
  TaskExecution,
  TaskOutboundAction,
  TaskPullRequest,
  TaskTemplate,
  Skill,
  AgentProfile,
  CatalogUse,
  TaskWorktree,
  TaskTransition
} from "../core/control-room.js";
import type { ProviderPreferences, TaskKind, TokenUsage } from "../core/contracts.js";
import { costReader } from "../core/consumption-insights.js";
import {
  automationConsumption, consumptionId, consumptionTokens, hasTokens, coordinationRunConsumption, executionConsumption, messageConsumption, planningConsumption, type ConsumptionLinks, type LateConsumptionStore
} from "../core/consumption.js";
import type { BudgetCall, BudgetSettings, ConsumptionReadingStore, ConsumptionView, ProviderLocalUsage } from "../core/consumption-budget.js";
import { comparablePath } from "../core/paths.js";
import type { PurposeDefaults } from "../core/purpose-defaults.js";
import { parseAutonomy, type AutonomyPolicy } from "../core/autonomy.js";
import { parseExecutionSettings, type ExecutionSettings } from "../core/execution-settings.js";
import type { ProjectBrief } from "../core/project-brief.js";
import { memoryFingerprint, type MemorySource, type ProjectMemory } from "../core/project-memory.js";
import type { StoredProjectArea } from "../core/project-area.js";
import type { Conversation, ConversationEvent, ConversationEventKind, ConversationMessage, ConversationSpace, ConversationSpaceSettings, ConversationStore } from "../core/conversations.js";
import type { ConversationImage, ImageMime } from "../core/conversation-attachments.js";
import type { Coordination, CoordinationIndexRow, CoordinationRun, CoordinationStatus, CoordinationStore, IndexedCoordinationRun } from "../core/coordination.js";
import type { ExecutionFeedback, RoutingDecision, RoutingDecisionFilter, RoutingEvidence, RoutingFallback, RoutingSettings, RoutingStore } from "../core/routing-intelligence-types.js";
import type { UnifiedUsage, UsageExecutionRow, UsagePlanningRow, UsageRunRow, UsageScope } from "../core/usage-history-types.js";
import { scopesOverlap, type WriteScope } from "../core/write-scope.js";
import type { ConsumptionCenterStore } from "../core/consumption-center-types.js";
import type { Charge, ChargeInput, ConsumptionPlan, ConsumptionPlanStore, PriceInput, PriceVersion } from "../core/consumption-insights-types.js";
import { consumptionNames, legacyFacts, unifiedFacts } from "./consumption-center-rows.js";
import { listPrices } from "./consumption-plan-rows.js";
import { readUnifiedUsage } from "./consumption-readings.js";
import { SqliteAutomationStore } from "./sqlite-automation-store.js";
import { SqliteConsumptionStore } from "./sqlite-consumption-store.js";
import { SqliteGoalActionStore } from "./sqlite-goal-action-store.js";
import { SqliteGoalRunStore } from "./sqlite-goal-run-store.js";
import { SqliteGoalStore } from "./sqlite-goal-store.js";
import { SqliteGoalWorktreeStore } from "./sqlite-goal-worktree-store.js";
import type { BudgetTurn } from "../core/budget-admission.js";
import { assertSupportedSchema, automationLeanContext, automationTables, consumptionRecords, executionPreferences, goalActionTables, goalApprovalTables, goalCheckpointTables, goalPermissionRecords, goalPlanTables, goalReviewTables, goalRunTables, goalTables, goalWorktreeTables, lookupIndexes, migrateSchema, type Migration } from "./control-room-migrations.js";
import {
  groupRows, isPresent, mapAgentProfile, mapConversation, mapConversationMessage, mapDelegation, mapDirectory, mapEvent, mapExecution, mapExecutionFileChange, mapExecutionSummary,
  mapFeedback, mapLog, mapOutboundAction, mapPermission, mapPreferences, mapProject, mapSkill, mapTask, mapTransition, nullableString, parseUsage, stringValue, type Row
} from "./control-room-rows.js";
import { prunePrivateImages, readPrivateImage, removePrivateImage, writePrivateImage } from "./private-image-files.js";
import { jsonPaths, largeRunFields, listUsagePlannings, listUsageRuns, mapUsageExecution, usageExecutionSql } from "./usage-rows.js";

/** Operator choices of an existing database, read without migrating or writing to it. */
export function readProviderPreferences(databasePath: string): Map<string, ProviderPreferences> {
  const db = new Database(databasePath, { readonly: true });
  try {
    const exists = db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'provider_settings'").get();
    const rows = exists ? db.prepare("SELECT * FROM provider_settings").all() as Row[] : [];
    return new Map(rows.map((row) => [stringValue(row, "provider_id"), mapPreferences(row)]));
  } finally { db.close(); }
}

/** SQLite persistence for the local Control Room. Database paths normally live under .eleazar/. */
export class SqliteControlRoomStore implements ControlRoomStore, ConversationStore, CoordinationStore, LateConsumptionStore, ConsumptionReadingStore, ConsumptionCenterStore, ConsumptionPlanStore {
  readonly #db: Database.Database;
  #closed = false;
  readonly automations: SqliteAutomationStore;
  /** Written together with each result. The history, the cards and the budgets only read it in the stage the operator activated. */
  readonly consumption: SqliteConsumptionStore;
  /** Records only. Nothing here starts or schedules a goal. */
  readonly goals: SqliteGoalStore;
  /** History of the supervised runs. Opening the database neither recovers nor resumes them: that belongs to the host. */
  readonly goalRuns: SqliteGoalRunStore;
  readonly goalWorktrees: SqliteGoalWorktreeStore;
  /** Audit of the actions of the agents in the goals. */
  readonly goalActions: SqliteGoalActionStore;

  constructor(databasePath: string) {
    mkdirSync(dirname(databasePath), { recursive: true });
    this.#db = new Database(databasePath);
    this.consumption = new SqliteConsumptionStore(this.#db);
    this.goals = new SqliteGoalStore(this.#db);
    this.goalRuns = new SqliteGoalRunStore(this.#db, this.goals);
    this.goalWorktrees = new SqliteGoalWorktreeStore(this.#db);
    this.goalActions = new SqliteGoalActionStore(this.#db);
    this.automations = new SqliteAutomationStore(this.#db, (run, projectId) => {
      const mirror = automationConsumption(run, projectId);
      if (mirror) this.consumption.record([mirror]);
    });
    try {
      const migrations: Migration[] = [{ version: 1, up: () => this.#createBaseSchema() }, lookupIndexes, executionPreferences, automationTables, automationLeanContext, consumptionRecords, goalTables, goalPlanTables, goalRunTables, goalReviewTables, goalPermissionRecords, goalWorktreeTables, goalApprovalTables, goalActionTables, goalCheckpointTables];
      assertSupportedSchema(this.#db, migrations);
      this.#db.pragma("journal_mode = WAL");
      this.#db.pragma("foreign_keys = ON");
      migrateSchema(this.#db, migrations);
      this.#db.transaction(() => {
        const exists = this.#db.prepare("SELECT 1 FROM conversation_images WHERE id = ?");
        prunePrivateImages(this.#conversationImageDirectory(), (id) => Boolean(exists.get(id)));
        const taskImageExists = this.#db.prepare("SELECT 1 FROM task_input_images WHERE image_id = ?");
        prunePrivateImages(this.#taskImageDirectory(), (id) => Boolean(taskImageExists.get(id)));
      }).immediate();
    } catch (error) {
      // Nobody else can close this handle, and an open one keeps the files locked on Windows.
      this.close();
      throw error;
    }
  }

  close(): void {
    if (this.#closed) return;
    this.#closed = true;
    this.#db.close();
  }

  isAutomationTask(taskId: string): boolean { return this.automations.ownsTask(taskId); }

  addConsumptionUsage(id: string, usage: TokenUsage): boolean { return this.consumption.addUsage(id, usage); }
  budgetRefusal(call: BudgetCall): string | null { return this.consumption.refusal(call); }
  previewBudget(turns: readonly BudgetTurn[]) { return this.consumption.admit(turns, false); }
  reserveBudget(turn: BudgetTurn) { return this.consumption.admit([turn], true); }
  consumptionView(now?: Date): ConsumptionView { return this.consumption.view(now); }
  saveBudgetSettings(settings: BudgetSettings): void { this.consumption.saveBudgetSettings(settings); }
  localUsage(now?: Date): Map<string, ProviderLocalUsage> | null { return this.consumption.localUsage(now); }
  consumptionPlan(now?: Date): ConsumptionPlan { return this.consumption.plan(now); }
  saveConsumptionPrice(price: PriceInput, now?: Date): PriceVersion { return this.consumption.savePrice(price, now); }
  saveConsumptionCharge(charge: ChargeInput, now?: Date): Charge { return this.consumption.saveCharge(charge, now); }
  removeConsumptionCharge(id: number): boolean { return this.consumption.removeCharge(id); }

  /** Reads the attempt as it is now. Called inside the transaction that changed it. */
  #recordExecution(executionId: string): void {
    const row = this.#db.prepare(`${usageExecutionSql} WHERE e.id = ?`).get(executionId) as Row | undefined;
    if (!row) return;
    const taskId = stringValue(row, "task_id");
    const coordinationRunId = nullableString(row, "coordination_run_id");
    const automation = this.automations.runOfExecution(taskId, executionId);
    const links: ConsumptionLinks = { taskId, ...(coordinationRunId ? { coordinationRunId } : {}),
      ...(automation ? { automationId: automation.automationId, automationRunId: automation.id } : {}) };
    this.consumption.record([executionConsumption(mapUsageExecution(row), links)]);
  }
  #conversationScope(conversationId: string): { projectId: string | null; areaId: string | null } {
    const row = this.#db.prepare("SELECT project_id, area_id FROM conversations WHERE id = ?").get(conversationId) as Row | undefined;
    return { projectId: row ? nullableString(row, "project_id") : null, areaId: row ? nullableString(row, "area_id") : null };
  }
  #recordMessage(message: ConversationMessage, interrupted = false): void {
    const { projectId, areaId } = this.#conversationScope(message.conversationId);
    const item = messageConsumption(message, { projectId, ...(areaId ? { areaId } : {}) }, interrupted);
    if (item) this.consumption.record([item]);
  }
  #recordPlanning({ id, conversationId, planning }: Coordination): void {
    if (planning) this.consumption.record([planningConsumption({ coordinationId: id, conversationId, ...this.#conversationScope(conversationId), turn: planning })]);
  }

  hasActiveTasks(): boolean {
    return Boolean(this.#db.prepare("SELECT 1 FROM tasks WHERE dispatch_lease IS NOT NULL OR status IN ('planning', 'running') LIMIT 1").get());
  }

  createProject(project: LocalProject): void {
    this.#db.transaction(() => {
      this.#db.prepare("INSERT INTO projects (id, name, path, isolation, created_at) VALUES (@id, @name, @path, @isolation, @createdAt)")
        .run({ id: project.id, name: project.name, path: project.path, isolation: project.isolation, createdAt: project.createdAt });
      const insertDirectory = this.#db.prepare(`INSERT INTO project_directories (id, project_id, name, path, position, is_git_repository, created_at)
        VALUES (@id, @projectId, @name, @path, @position, @isGitRepository, @createdAt)`);
      project.directories.forEach((directory, position) => insertDirectory.run({ ...directory, projectId: project.id, position, isGitRepository: directory.isGitRepository ? 1 : 0 }));
    })();
  }
  getProject(id: string): LocalProject | null {
    const row = this.#db.prepare("SELECT * FROM projects WHERE id = ?").get(id);
    return mapProject(row, row ? this.#directoriesFor(id) : []);
  }
  getProjectBrief(projectId: string): ProjectBrief | null {
    const row = this.#db.prepare(`SELECT project_id, objective, decisions, next_steps, source_task_ids_json, revision, updated_at
      FROM project_briefs WHERE project_id = ?`).get(projectId) as Row | undefined;
    if (!row) return null;
    // A deleted task ceases to be a source. Retain the manually confirmed project notes.
    const sources = JSON.parse(stringValue(row, "source_task_ids_json")) as string[];
    const exists = this.#db.prepare("SELECT 1 FROM tasks WHERE id = ? AND project_id = ?");
    return { projectId, objective: stringValue(row, "objective"), decisions: stringValue(row, "decisions"),
      nextSteps: stringValue(row, "next_steps"), sourceTaskIds: sources.filter((id) => exists.get(id, projectId)),
      revision: stringValue(row, "revision"), updatedAt: stringValue(row, "updated_at") };
  }
  saveProjectBrief(brief: ProjectBrief, expectedRevision: string | null): boolean {
    const { sourceTaskIds, ...values } = brief;
    const params = { ...values, sources: JSON.stringify(sourceTaskIds), oldRevision: expectedRevision };
    if (expectedRevision === null) {
      return this.#db.prepare(`INSERT INTO project_briefs (project_id, objective, decisions, next_steps, source_task_ids_json, revision, updated_at)
        VALUES (@projectId, @objective, @decisions, @nextSteps, @sources, @revision, @updatedAt)
        ON CONFLICT(project_id) DO NOTHING`).run(params).changes === 1;
    }
    return this.#db.prepare(`UPDATE project_briefs SET objective = @objective, decisions = @decisions, next_steps = @nextSteps,
      source_task_ids_json = @sources, revision = @revision, updated_at = @updatedAt
      WHERE project_id = @projectId AND revision = @oldRevision`).run(params).changes === 1;
  }
  listProjects(): LocalProject[] {
    const directories = groupRows(this.#db.prepare("SELECT * FROM project_directories ORDER BY project_id, position").all(), "project_id");
    return this.#db.prepare("SELECT * FROM projects ORDER BY created_at DESC").all().map((row) =>
      mapProject(row, (directories.get(stringValue(row as Row, "id")) ?? []).map(mapDirectory).filter(isPresent))).filter(isPresent);
  }
  setProjectAutoDelegate(id: string, autoDelegate: boolean): LocalProject | null {
    this.#db.prepare("UPDATE projects SET auto_delegate = ? WHERE id = ?").run(autoDelegate ? 1 : 0, id);
    return this.getProject(id);
  }
  setProjectIsolation(id: string, isolation: LocalProject["isolation"]): LocalProject | null {
    this.#db.prepare("UPDATE projects SET isolation = ? WHERE id = ?").run(isolation, id);
    return this.getProject(id);
  }
  updateProject(project: LocalProject): LocalProject | null {
    return this.#db.transaction(() => {
      const result = this.#db.prepare("UPDATE projects SET name = @name, path = @path, isolation = @isolation WHERE id = @id").run(project);
      if (result.changes !== 1) return null;
      const keep = project.directories.map((directory) => directory.id);
      const existing = this.#directoriesFor(project.id).map((directory) => directory.id);
      for (const id of existing.filter((item) => !keep.includes(item))) this.#db.prepare("DELETE FROM project_directories WHERE id = ?").run(id);
      // Positions are unique per project; move the kept rows out of the way before renumbering.
      this.#db.prepare("UPDATE project_directories SET position = -1 - position WHERE project_id = ?").run(project.id);
      const update = this.#db.prepare("UPDATE project_directories SET name = @name, position = @position WHERE id = @id AND project_id = @projectId");
      const insert = this.#db.prepare(`INSERT INTO project_directories (id, project_id, name, path, position, is_git_repository, created_at)
        VALUES (@id, @projectId, @name, @path, @position, @isGitRepository, @createdAt)`);
      project.directories.forEach((directory, position) => {
        if (existing.includes(directory.id)) update.run({ id: directory.id, projectId: project.id, name: directory.name, position });
        else insert.run({ ...directory, projectId: project.id, position, isGitRepository: directory.isGitRepository ? 1 : 0 });
      });
      return this.getProject(project.id);
    })();
  }
  readonly #projectPublications = new Set<string>();

  async withProjectPublication<T>(directoryId: string, operation: () => Promise<T>): Promise<T> {
    if (this.hasActiveDispatchForDirectories([directoryId]) || this.hasActivePublicationForDirectories([directoryId])) {
      throw Object.assign(new Error("Uma tarefa ou publicação ocupa esta pasta. Aguarde a conclusão."), { statusCode: 409 });
    }
    this.#projectPublications.add(directoryId);
    try { return await operation(); }
    finally { this.#projectPublications.delete(directoryId); }
  }

  isDirectoryInUse(directoryId: string): boolean {
    return this.#projectPublications.has(directoryId) || ["task_directory_scopes", "task_worktrees", "task_pull_requests", "execution_file_changes"].some((table) =>
      Boolean(this.#db.prepare(`SELECT 1 FROM ${table} WHERE directory_id = ? LIMIT 1`).get(directoryId)))
      || Boolean(this.#db.prepare("SELECT 1 FROM tasks WHERE target_directory_id = ? LIMIT 1").get(directoryId))
      || Boolean(this.#db.prepare("SELECT 1 FROM project_areas WHERE directory_id = ? AND archived_at IS NULL LIMIT 1").get(directoryId))
      || this.goals.usesDirectory(directoryId);
  }
  hasActiveDispatchForDirectories(directoryIds: readonly string[], excludingTaskId?: string): boolean {
    return this.#hasActiveDispatch(this.#sharedDirectoryIds(directoryIds, this.#resolveFolders()), excludingTaskId);
  }
  /** `directoryIds` already includes every registered folder that shares files with the requested ones. */
  #hasActiveDispatch(directoryIds: readonly string[], excludingTaskId?: string): boolean {
    if (!directoryIds.length) return false;
    const placeholders = directoryIds.map(() => "?").join(", ");
    const rows = this.#db.prepare(`SELECT DISTINCT t.id FROM tasks t JOIN task_directory_scopes scope ON scope.task_id = t.id
      WHERE scope.directory_id IN (${placeholders}) AND t.uses_worktree = 0
      AND ((t.status = 'running' OR (t.status = 'planning' AND t.waiting_for_slot = 0)) OR (t.status = 'waiting_approval' AND t.dispatch_lease IS NOT NULL))`)
      .all(...directoryIds) as Array<{ id: string }>;
    const active = new Set(rows.map((row) => row.id));
    const own = excludingTaskId ? this.#writeScopes.get(excludingTaskId)?.scope : undefined;
    for (const id of this.heldWriteTaskIds()) {
      // Two registered folders can be the same physical one under different paths.
      if (this.#taskDirectoryIds(id).some((directoryId) => directoryIds.includes(directoryId)) ||
        own && scopesOverlap(own, this.#writeScopes.get(id)!.scope)) active.add(id);
    }
    if (excludingTaskId) active.delete(excludingTaskId);
    return [...active].some((id) => {
      const other = this.#writeScopes.get(id)?.scope;
      return !own || !other || scopesOverlap(own, other);
    });
  }
  sharesDirectories(taskId: string, otherTaskId: string): boolean {
    const own = this.#writeScopes.get(taskId)?.scope;
    const other = this.#writeScopes.get(otherTaskId)?.scope;
    if (own && other) return scopesOverlap(own, other);
    const shared = this.#sharedDirectoryIds(this.#taskDirectoryIds(taskId), this.#resolveFolders());
    return this.#taskDirectoryIds(otherTaskId).some((id) => shared.includes(id));
  }
  /** Lives with the host: a restart ends the processes and the recovery fails their tasks, so nothing stays reserved. */
  readonly #writeScopes = new Map<string, { scope: WriteScope; held: boolean }>();
  reserveWriteScope(taskId: string, scope: WriteScope): void { this.#writeScopes.set(taskId, { scope, held: false }); }
  holdWriteScope(taskId: string): void {
    const entry = this.#writeScopes.get(taskId);
    if (entry) entry.held = true;
  }
  releaseWriteScope(taskId: string): void { this.#writeScopes.delete(taskId); }
  heldWriteTaskIds(): string[] { return [...this.#writeScopes].filter(([, entry]) => entry.held).map(([id]) => id); }
  hasActivePublicationForDirectories(directoryIds: readonly string[], excludingActionId?: string): boolean {
    return this.#hasActivePublication(this.#sharedDirectoryIds(directoryIds, this.#resolveFolders()), excludingActionId);
  }
  #hasActivePublication(shared: readonly string[], excludingActionId?: string): boolean {
    if (shared.some((id) => this.#projectPublications.has(id))) return true;
    return this.listActiveOutboundActions().some((action) => action.id !== excludingActionId && action.targets.some((target) => target.direct && shared.includes(target.directoryId)));
  }
  #registeredFolders(): Array<{ id: string; path: string }> {
    return this.#db.prepare("SELECT id, path FROM project_directories ORDER BY id").all() as Array<{ id: string; path: string }>;
  }
  /** Reads the disk for every registered folder, which can be slow (network, sleeping drive): never inside a write transaction. */
  #resolveFolders(): ResolvedFolder[] {
    const canonical = (path: string) => { try { return comparablePath(realpathSync(path)); } catch { return comparablePath(path); } };
    return this.#registeredFolders().map((folder) => ({ ...folder, canonical: canonical(folder.path) }));
  }
  /** Registered folders that are the requested ones, contain them or are inside them, under any alias. */
  #sharedDirectoryIds(ids: readonly string[], folders: readonly ResolvedFolder[]): string[] {
    const paths = new Set(folders.filter((folder) => ids.includes(folder.id)).map((folder) => folder.canonical));
    return folders.filter(({ canonical: path }) => [...paths].some((other) => path === other || path.startsWith(other + sep) || other.startsWith(path + sep))).map((folder) => folder.id);
  }
  /**
   * Resolves the folders first and only then takes the write lock, under which `operation` checks
   * the occupancy and reserves. Folders registered or removed in between make it start over, so a
   * reservation never relies on paths that no longer describe the projects. An isolated task locks
   * no folder, so it skips the disk.
   */
  #reserveFolders<T>(usesWorktree: boolean, operation: (shared: (ids: readonly string[]) => string[]) => T): T {
    for (let attempt = 0; attempt < 5; attempt += 1) {
      const folders = usesWorktree ? [] : this.#resolveFolders();
      const outcome = this.#db.transaction((): { value: T } | null => {
        const current = usesWorktree ? [] : this.#registeredFolders();
        if (current.length !== folders.length || current.some((folder, index) => folder.id !== folders[index]!.id || folder.path !== folders[index]!.path)) return null;
        return { value: operation((ids) => this.#sharedDirectoryIds(ids, folders)) };
      }).immediate();
      if (outcome) return outcome.value;
    }
    throw Object.assign(new Error("As pastas dos projetos mudaram durante a reserva. Tente novamente."), { statusCode: 409 });
  }
  createTask(task: ControlRoomTask, imageInput?: import("../core/control-room.js").TaskImageInput): void {
    const createdImages: string[] = [];
    const directory = this.#taskImageDirectory();
    const create = this.#db.transaction(() => {
      this.#db.prepare(`INSERT INTO tasks (id, project_id, area_id, target_directory_id, uses_worktree, title, prompt, priority, status, kind, worktree_path, dispatch_lease, comparison_id, agent_profile_id, profile_guidance_only, skill_ids_json, coordination_run_id, created_at, updated_at)
        VALUES (@id, @projectId, @areaId, @targetDirectoryId, @usesWorktree, @title, @prompt, @priority, @status, @kind, @worktreePath, @dispatchLease, @comparisonId, @agentProfileId, @profileGuidanceOnly, @skillIdsJson, @coordinationRunId, @createdAt, @updatedAt)`).run({ ...task, areaId: task.areaId ?? null, coordinationRunId: task.coordinationRunId ?? null, comparisonId: task.comparisonId ?? null,
        agentProfileId: task.agentProfileId ?? null, profileGuidanceOnly: task.profileGuidanceOnly ? 1 : 0, skillIdsJson: task.skillIds?.length ? JSON.stringify(task.skillIds) : null, usesWorktree: task.usesWorktree ? 1 : 0 });
      this.#replaceTaskDirectoryScope(task.id, task.directoryIds);
      if (imageInput?.images.length) {
        const insert = this.#db.prepare("INSERT INTO task_input_images (task_id, position, provider, mime_type, image_id, size_bytes, sha256) VALUES (?, ?, ?, ?, ?, ?, ?)");
        imageInput.images.forEach((image, index) => {
          const file = writePrivateImage(directory, Buffer.from(image.data, "base64"));
          createdImages.push(file.id);
          insert.run(task.id, index, imageInput.provider, image.mimeType, file.id, file.size, file.sha256);
        });
      }
    });
    try { create(); }
    catch (error) {
      for (const id of createdImages) { try { removePrivateImage(directory, id); } catch { /* Preserve the transaction error; startup can prune. */ } }
      throw error;
    }
  }
  #taskImageDirectory(): string { return resolve(this.#db.name + ".task-images"); }
  getTaskImageInput(taskId: string): import("../core/control-room.js").TaskImageInput | null {
    type ImageInput = import("../core/control-room.js").TaskImageInput;
    const rows = this.#db.prepare("SELECT provider, mime_type, image_id, size_bytes, sha256 FROM task_input_images WHERE task_id = ? ORDER BY position").all(taskId) as
      Array<{ provider: ImageInput["provider"]; mime_type: ImageInput["images"][number]["mimeType"]; image_id: string; size_bytes: number; sha256: string }>;
    if (!rows.length) return null;
    return { provider: rows[0]!.provider, images: rows.map((row) => ({
      mimeType: row.mime_type,
      data: readPrivateImage(this.#taskImageDirectory(), { id: row.image_id, size: row.size_bytes, sha256: row.sha256 }).toString("base64")
    })) };
  }
  getTask(id: string): ControlRoomTask | null {
    const row = this.#db.prepare("SELECT * FROM tasks WHERE id = ?").get(id);
    return mapTask(row, row ? this.#taskDirectoryIds(id) : [], row ? this.#taskBranch(id) : null);
  }
  listTasks(projectId?: string): ControlRoomTask[] {
    // Three queries whatever the number of tasks: the rows, their folders and the branch of their first checkout.
    const only = projectId ? "WHERE task_id IN (SELECT id FROM tasks WHERE project_id = @projectId)" : "";
    const all = (sql: string) => projectId ? this.#db.prepare(sql).all({ projectId }) : this.#db.prepare(sql).all();
    const rows = all(`SELECT * FROM tasks ${projectId ? "WHERE project_id = @projectId" : ""} ORDER BY created_at DESC`);
    const scopes = groupRows(all(`SELECT task_id, directory_id FROM task_directory_scopes ${only} ORDER BY task_id, position`), "task_id");
    const branches = groupRows(all(`SELECT task_id, branch FROM task_worktrees ${only} ORDER BY task_id, directory_id`), "task_id");
    return rows.map((row) => {
      const id = stringValue(row as Row, "id");
      const branch = branches.get(id)?.[0];
      return mapTask(row, (scopes.get(id) ?? []).map((scope) => stringValue(scope, "directory_id")), branch ? stringValue(branch, "branch") : null);
    }).filter(isPresent);
  }
  readSnapshot(excludeAreaTasks = false): ControlRoomSnapshot {
    // One read transaction: every list describes the same moment, in a fixed number of queries.
    return this.#db.transaction(() => {
      const tasks = this.listTasks().filter((task) => !excludeAreaTasks || task.areaId === undefined);
      const runs = groupRows(this.#db.prepare(`SELECT ${executionSummaryColumns} FROM executions e ORDER BY e.rowid DESC`).all(), "task_id");
      const executions = tasks.flatMap((task) => (runs.get(task.id) ?? []).map(mapExecutionSummary));
      const logs = groupRows(this.#db.prepare("SELECT * FROM execution_logs ORDER BY rowid").all(), "execution_id");
      return {
        projects: this.listProjects(), tasks, executions,
        logs: executions.flatMap((execution) => (logs.get(execution.id) ?? []).map(mapLog).filter(isPresent)),
        actions: this.listOutboundActions(), pullRequests: this.listTaskPullRequests()
      };
    })();
  }
  listExecutionHistory({ taskId, before, limit }: ExecutionHistoryQuery): ExecutionHistoryPage {
    // Area tasks have their own screens and never enter the general history.
    const rows = this.#db.prepare(`SELECT ${executionSummaryColumns}, e.rowid AS position, t.title AS task_title, t.project_id
      FROM executions e JOIN tasks t ON t.id = e.task_id
      WHERE t.area_id IS NULL AND (@taskId IS NULL OR e.task_id = @taskId) AND (@before IS NULL OR e.rowid < @before)
      ORDER BY e.rowid DESC LIMIT @limit`).all({ taskId: taskId ?? null, before: before ?? null, limit: limit + 1 }) as Row[];
    const page = rows.slice(0, limit);
    const ids = JSON.stringify(page.map((row) => stringValue(row, "id")));
    const logs = new Map((this.#db.prepare(`SELECT * FROM execution_logs WHERE rowid IN (
      SELECT MAX(rowid) FROM execution_logs WHERE execution_id IN (SELECT value FROM json_each(?)) GROUP BY execution_id)`).all(ids))
      .map(mapLog).filter(isPresent).map((log) => [log.executionId, log]));
    return {
      items: page.map((row) => ({ execution: mapExecutionSummary(row), taskTitle: stringValue(row, "task_title"), projectId: stringValue(row, "project_id"),
        lastLog: logs.get(stringValue(row, "id")) ?? null })),
      nextCursor: rows.length > limit ? Number(page.at(-1)!.position) : null
    };
  }
  listLatestExecutions(taskIds: readonly string[]): ExecutionSummary[] {
    if (!taskIds.length) return [];
    const rows = this.#db.prepare(`SELECT ${executionSummaryColumns} FROM executions e WHERE e.rowid IN (
      SELECT MAX(rowid) FROM executions WHERE task_id IN (SELECT value FROM json_each(?)) GROUP BY task_id)`).all(JSON.stringify(taskIds));
    const latest = groupRows(rows, "task_id");
    return taskIds.flatMap((id) => (latest.get(id) ?? []).map(mapExecutionSummary));
  }
  hasRunningExecution(provider: string): boolean {
    return Boolean(this.#db.prepare(`SELECT 1 FROM tasks t JOIN executions e ON e.task_id = t.id
      WHERE t.dispatch_lease IS NOT NULL AND e.status = 'running' AND e.provider = ? LIMIT 1`).get(provider));
  }
  tokensByProvider(since: string, until: string): Map<string, { total: number; period: number }> {
    const rows = this.#db.prepare(`SELECT provider, SUM(json_extract(usage_json, '$.total')) AS total,
        SUM(CASE WHEN finished_at >= @since AND finished_at < @until THEN json_extract(usage_json, '$.total') ELSE 0 END) AS period
      FROM executions WHERE provider IS NOT NULL AND json_valid(usage_json) GROUP BY provider`).all({ since, until }) as Row[];
    return new Map(rows.map((row) => [stringValue(row, "provider"), { total: Number(row.total ?? 0), period: Number(row.period ?? 0) }]));
  }
  updateTask(task: ControlRoomTask): void {
    this.#db.transaction(() => {
      const result = this.#db.prepare(`UPDATE tasks SET target_directory_id = @targetDirectoryId, uses_worktree = @usesWorktree, title = @title, prompt = @prompt, priority = @priority, status = @status,
        kind = @kind, worktree_path = @worktreePath, dispatch_lease = @dispatchLease, updated_at = @updatedAt WHERE id = @id`).run({ ...task, usesWorktree: task.usesWorktree ? 1 : 0 });
      if (result.changes !== 1) throw new Error("Tarefa nao encontrada para atualizacao.");
      this.#replaceTaskDirectoryScope(task.id, task.directoryIds);
    })();
  }
  transitionTask(task: ControlRoomTask, transition: TaskTransition): ControlRoomTask | null {
    return this.#db.transaction(() => {
      const previous = this.getTask(task.id);
      if (!previous) return null;
      const fromDispatchLease = transition.fromDispatchLease;
      const result = this.#db.prepare(`UPDATE tasks SET target_directory_id = @targetDirectoryId, uses_worktree = @usesWorktree, title = @title, prompt = @prompt, priority = @priority, status = @status,
        kind = @kind, worktree_path = @worktreePath, dispatch_lease = @dispatchLease, updated_at = @updatedAt
        WHERE id = @id AND status = @fromStatus
          AND ((@fromDispatchLease IS NULL AND dispatch_lease IS NULL) OR dispatch_lease = @fromDispatchLease)`).run({
        ...task, usesWorktree: task.usesWorktree ? 1 : 0, fromStatus: transition.fromStatus, fromDispatchLease
      });
      if (result.changes !== 1) return null;
      this.recordTransition(transition);
      if (previous.dispatchLease && previous.dispatchLease !== task.dispatchLease) {
        const replaced = this.#db.prepare(`UPDATE executions SET status = 'cancelled', finished_at = @finishedAt, summary = 'tentativa substituida'
          WHERE task_id = @taskId AND lease_id = @leaseId AND status = 'planned'`).run({ taskId: task.id, leaseId: previous.dispatchLease, finishedAt: transition.createdAt });
        if (replaced.changes) this.#recordExecution(this.#executionIdFor(task.id, previous.dispatchLease));
      }
      return task;
    }).immediate();
  }
  getExecutionLimits(): import("../core/control-room.js").ExecutionLimits {
    const row = this.#db.prepare("SELECT limits_json FROM execution_settings WHERE id = 1").get() as Row | undefined;
    return row ? JSON.parse(stringValue(row, "limits_json")) as import("../core/control-room.js").ExecutionLimits : { global: 3, providers: {} };
  }
  saveExecutionLimits(limits: import("../core/control-room.js").ExecutionLimits): void {
    this.#db.prepare("INSERT INTO execution_settings VALUES (1, ?) ON CONFLICT(id) DO UPDATE SET limits_json = excluded.limits_json").run(JSON.stringify(limits));
  }
  admitDispatch(taskId: string, leaseId: string): boolean {
    const usesWorktree = this.getTask(taskId)?.usesWorktree ?? false;
    return this.#reserveFolders(usesWorktree, (sharedWith) => {
      const task = this.getTask(taskId);
      if (!task?.waitingForSlot || task.dispatchLease !== leaseId || task.usesWorktree !== usesWorktree) return false;
      if (!task.usesWorktree) {
        const shared = sharedWith(task.directoryIds);
        if (this.#hasActiveDispatch(shared, taskId) || this.#hasActivePublication(shared)) return false;
      }
      return this.#db.prepare("UPDATE tasks SET waiting_for_slot = 0 WHERE id = ?").run(taskId).changes === 1;
    });
  }
  claimDispatch(taskId: string, attempt: import("../core/control-room.js").DispatchAttempt): ControlRoomTask | null {
    return this.#reserveFolders(attempt.usesWorktree, (sharedWith) => {
      const current = this.getTask(taskId);
      // A new turn starts from the queue or, for a follow-up message, from a finished turn.
      const fromStatus = attempt.transition.fromStatus;
      if (!current || current.status !== fromStatus || !["queued", "completed", "failed"].includes(fromStatus)) return null;
      if (!attempt.usesWorktree) {
        const shared = sharedWith(current.directoryIds);
        if (!attempt.waitingForSlot && this.#hasActiveDispatch(shared, taskId)) return null;
        if (this.#hasActivePublication(shared)) return null;
      }
      const claimed = { ...current, ...(attempt.waitingForSlot ? { waitingForSlot: true as const } : {}), status: "planning" as const, usesWorktree: attempt.usesWorktree, dispatchLease: attempt.leaseId, updatedAt: attempt.transition.createdAt };
      const result = this.#db.prepare(`UPDATE tasks SET status = @status, uses_worktree = @usesWorktree, dispatch_lease = @dispatchLease, updated_at = @updatedAt, waiting_for_slot = @waitingForSlot
        WHERE id = @id AND status = @fromStatus AND dispatch_lease IS NULL`).run({ ...claimed, fromStatus, waitingForSlot: attempt.waitingForSlot ? 1 : 0, usesWorktree: claimed.usesWorktree ? 1 : 0 });
      if (result.changes !== 1) return null;
      this.recordTransition(attempt.transition);
      this.recordDelegation(attempt.decision);
      this.createExecution(attempt.execution);
      if (attempt.waitingForSlot) {
        this.appendLog({ id: randomUUID(), executionId: attempt.execution.id, level: "info", message: "Aguardando vaga na fila de execucoes.", createdAt: attempt.transition.createdAt });
      }
      return claimed;
    });
  }
  completeDispatchPreparation(taskId: string, leaseId: string, worktrees: readonly TaskWorktree[] | null, transition: TaskTransition, startedAt: string): ControlRoomTask | null {
    return this.#db.transaction(() => {
      const current = this.getTask(taskId);
      if (!current || current.status !== "planning" || current.dispatchLease !== leaseId) return null;
      if (worktrees?.length) {
        const insert = this.#db.prepare(`INSERT OR REPLACE INTO task_worktrees (task_id, directory_id, path, branch, base_commit, created_at)
          VALUES (@taskId, @directoryId, @path, @branch, @baseCommit, @createdAt)`);
        // The first record wins: a recreated worktree keeps the commit its branch really started from.
        const isolation = this.#db.prepare(`INSERT INTO task_isolations (task_id, directory_id, path, branch, base_commit, created_at)
          VALUES (@taskId, @directoryId, @path, @branch, @baseCommit, @createdAt) ON CONFLICT(task_id, directory_id) DO NOTHING`);
        for (const worktree of worktrees) { insert.run(worktree); isolation.run(worktree); }
      }
      const target = worktrees?.find((item) => item.directoryId === current.targetDirectoryId) ?? worktrees?.[0];
      const completed = { ...current, status: "running" as const, worktreePath: target?.path ?? current.worktreePath, branch: target?.branch ?? current.branch ?? null, updatedAt: transition.createdAt };
      const task = this.#db.prepare(`UPDATE tasks SET status = @status, worktree_path = @worktreePath, updated_at = @updatedAt
        WHERE id = @id AND status = 'planning' AND dispatch_lease = @leaseId`).run({ ...completed, leaseId });
      if (task.changes !== 1) return null;
      const execution = this.#db.prepare(`UPDATE executions SET status = 'running', started_at = @startedAt
        WHERE task_id = @taskId AND lease_id = @leaseId AND status = 'planned'`).run({ taskId, leaseId, startedAt });
      if (execution.changes !== 1) throw new Error("Execucao reservada nao encontrada.");
      this.recordTransition(transition);
      const executionId = this.#executionIdFor(taskId, leaseId);
      this.#insertEvent(executionId, "started", {});
      this.#recordExecution(executionId);
      return completed;
    }).immediate();
  }
  failDispatchAttempt(taskId: string, leaseId: string, transition: TaskTransition, executionSummary: string, log: ExecutionLog): ControlRoomTask | null {
    return this.#db.transaction(() => {
      const current = this.getTask(taskId);
      if (!current || current.status !== "planning" || current.dispatchLease !== leaseId) return null;
      const failed = { ...current, status: "failed" as const, dispatchLease: null, updatedAt: transition.createdAt };
      const task = this.#db.prepare(`UPDATE tasks SET status = @status, dispatch_lease = NULL, updated_at = @updatedAt
        WHERE id = @id AND status = 'planning' AND dispatch_lease = @leaseId`).run({ ...failed, leaseId });
      if (task.changes !== 1) return null;
      const execution = this.#db.prepare(`UPDATE executions SET status = 'failed', finished_at = @finishedAt, summary = @summary
        WHERE task_id = @taskId AND lease_id = @leaseId AND status = 'planned'`).run({ taskId, leaseId, finishedAt: transition.createdAt, summary: executionSummary });
      if (execution.changes !== 1) throw new Error("Execucao reservada nao encontrada.");
      this.recordTransition(transition);
      this.appendLog(log);
      const executionId = this.#executionIdFor(taskId, leaseId);
      this.#insertEvent(executionId, "failed", { summary: executionSummary });
      this.#recordExecution(executionId);
      return failed;
    }).immediate();
  }
  createExecution(execution: TaskExecution): void {
    this.#db.transaction(() => {
      this.#db.prepare(`INSERT INTO executions (id, task_id, lease_id, provider, status, started_at, finished_at, summary, output, usage_json, prompt)
        VALUES (@id, @taskId, @leaseId, @provider, @status, @startedAt, @finishedAt, @summary, @output, @usageJson, @prompt)`).run({ ...execution, output: execution.output ?? null, usageJson: execution.usage ? JSON.stringify(execution.usage) : null, prompt: execution.prompt ?? null });
      this.#recordExecution(execution.id);
    }).immediate();
  }
  getExecution(id: string): TaskExecution | null { return mapExecution(this.#db.prepare("SELECT * FROM executions WHERE id = ?").get(id)); }
  updateExecution(execution: TaskExecution): void {
    this.#db.transaction(() => {
      const result = this.#db.prepare(`UPDATE executions SET lease_id = @leaseId, provider = @provider, status = @status, started_at = @startedAt,
        finished_at = @finishedAt, summary = @summary, output = @output, usage_json = @usageJson WHERE id = @id`).run({ ...execution, output: execution.output ?? null, usageJson: execution.usage ? JSON.stringify(execution.usage) : null });
      if (result.changes !== 1) throw new Error("Execucao nao encontrada para atualizacao.");
      this.#recordExecution(execution.id);
    }).immediate();
  }
  listExecutions(taskId: string): TaskExecution[] {
    return this.#db.prepare("SELECT * FROM executions WHERE task_id = ? ORDER BY rowid DESC").all(taskId).map(mapExecution).filter(isPresent);
  }
  listExecutionFiles(executionId: string): ExecutionFileChange[] {
    return this.#db.prepare("SELECT * FROM execution_file_changes WHERE execution_id = ? ORDER BY directory_id, path")
      .all(executionId).map(mapExecutionFileChange).filter(isPresent);
  }
  appendLog(log: ExecutionLog): void {
    this.#db.prepare("INSERT INTO execution_logs (id, execution_id, level, message, created_at) VALUES (@id, @executionId, @level, @message, @createdAt)").run(log);
  }
  listLogs(executionId: string): ExecutionLog[] {
    return this.#db.prepare("SELECT * FROM execution_logs WHERE execution_id = ? ORDER BY rowid").all(executionId).map(mapLog).filter(isPresent);
  }
  recordDelegation(decision: DelegationDecision): void {
    const { routing, ...values } = decision;
    this.#db.prepare(`INSERT INTO delegation_decisions (id, task_id, selected_provider, reason, candidates_json, actions_json, created_at, routing_json)
      VALUES (@id, @taskId, @selectedProvider, @reason, @candidatesJson, @actionsJson, @createdAt, @routingJson)`).run({
      ...values, candidatesJson: JSON.stringify(decision.candidates), actionsJson: JSON.stringify(decision.requestedActions), routingJson: routing ? JSON.stringify(routing) : null
    });
  }
  listDelegations(taskId: string): DelegationDecision[] {
    return this.#db.prepare("SELECT * FROM delegation_decisions WHERE task_id = ? ORDER BY rowid").all(taskId).map(mapDelegation).filter(isPresent);
  }
  recordTransition(transition: TaskTransition): void {
    this.#db.prepare(`INSERT INTO task_transitions (id, task_id, from_status, from_lease, to_status, actor, reason, created_at)
      VALUES (@id, @taskId, @fromStatus, @fromDispatchLease, @toStatus, @actor, @reason, @createdAt)`).run(transition);
  }
  listTransitions(taskId: string): TaskTransition[] {
    return this.#db.prepare("SELECT * FROM task_transitions WHERE task_id = ? ORDER BY rowid").all(taskId).map(mapTransition).filter(isPresent);
  }

  setExecutionMetadata(executionId: string, leaseId: string, transport: TaskExecution["transport"], model: string | null, sessionId: string | null = null): boolean {
    return this.#db.transaction(() => {
      const result = this.#db.prepare(`UPDATE executions SET transport = @transport, model = COALESCE(@model, model),
        session_id = COALESCE(@sessionId, session_id) WHERE id = @executionId AND lease_id = @leaseId
        AND status IN ('planned', 'running')`).run({ executionId, leaseId, transport: transport ?? null, model, sessionId });
      if (result.changes === 1) this.#recordExecution(executionId);
      return result.changes === 1;
    }).immediate();
  }
  reassignExecution(executionId: string, leaseId: string, step: RoutingFallback, transport: TaskExecution["transport"]): ExecutionEvent | null {
    return this.#db.transaction(() => {
      const current = this.#db.prepare(`SELECT e.provider, e.task_id FROM executions e JOIN tasks t ON t.id = e.task_id
        WHERE e.id = ? AND e.lease_id = ? AND t.dispatch_lease = ? AND e.status IN ('planned', 'running') AND t.status IN ('planning', 'running')`)
        .get(executionId, leaseId, leaseId) as { provider: string | null; task_id: string } | undefined;
      if (!current || current.provider !== step.from.provider) return null;
      const decision = this.#db.prepare(`SELECT id, routing_json FROM delegation_decisions
        WHERE task_id = ? AND json_extract(routing_json, '$.executionId') = ?`).get(current.task_id, executionId) as { id: string; routing_json: string } | undefined;
      if (!decision) return null;
      const routing = JSON.parse(decision.routing_json) as NonNullable<DelegationDecision["routing"]>;
      const { fallbacks = [] } = routing;
      const { to } = step;
      if (to && [routing.selected, ...fallbacks.flatMap((item) => [item.from, item.to])].some((item) => item?.provider === to.provider)) return null;
      this.#db.prepare("UPDATE delegation_decisions SET routing_json = ? WHERE id = ?").run(JSON.stringify({ ...routing, fallbacks: [...fallbacks, step] }), decision.id);
      if (to) {
        this.#db.prepare("UPDATE executions SET provider = ?, model = ?, transport = ?, session_id = NULL WHERE id = ?").run(to.provider, to.model, transport ?? null, executionId);
        // The record still names the provider that received nothing, and a merge could keep it.
        this.consumption.forgetUnused(consumptionId("execution", executionId));
        this.#recordExecution(executionId);
      }
      return this.#insertEvent(executionId, "provider_fallback", { ...step });
    }).immediate();
  }
  appendExecutionEvent(executionId: string, leaseId: string, kind: string, payload: Record<string, unknown>): ExecutionEvent | null {
    return this.#db.transaction(() => {
      const active = this.#db.prepare(`SELECT 1 FROM executions e JOIN tasks t ON t.id = e.task_id
        WHERE e.id = ? AND e.lease_id = ? AND t.dispatch_lease = ? AND e.status = 'running'
        AND t.status IN ('running', 'waiting_approval')`).get(executionId, leaseId, leaseId);
      return active ? this.#insertEvent(executionId, kind, payload) : null;
    })();
  }
  listExecutionEvents(executionId: string, afterSequence = 0, limit = -1): ExecutionEvent[] {
    return this.#db.prepare("SELECT * FROM execution_events WHERE execution_id = ? AND sequence > ? ORDER BY sequence LIMIT ?")
      .all(executionId, afterSequence, limit).map(mapEvent).filter(isPresent);
  }
  requestExecutionPermission(permission: ExecutionPermission): ExecutionEvent | null {
    return this.#db.transaction(() => {
      const row = this.#db.prepare(`SELECT e.task_id, t.status FROM executions e JOIN tasks t ON t.id = e.task_id
        WHERE e.id = ? AND e.lease_id = ? AND e.status = 'running' AND t.dispatch_lease = ?
        AND t.status IN ('running', 'waiting_approval')`).get(permission.executionId, permission.leaseId, permission.leaseId) as { task_id: string; status: string } | undefined;
      if (!row) return null;
      this.#db.prepare(`INSERT INTO execution_permissions (id, execution_id, lease_id, tool_call_id, title, tool_kind, tool_name, locations_json, requires_elevation, options_json, status, selected_option_id, created_at, resolved_at)
        VALUES (@id, @executionId, @leaseId, @toolCallId, @title, @toolKind, @toolName, @locationsJson, @requiresElevation, @optionsJson, 'pending', NULL, @createdAt, NULL)`)
        .run({ ...permission, locationsJson: JSON.stringify(permission.locations), requiresElevation: permission.requiresElevation ? 1 : 0,
          optionsJson: JSON.stringify(permission.options) });
      this.#db.prepare("UPDATE tasks SET status = 'waiting_approval', updated_at = ? WHERE id = ? AND dispatch_lease = ?")
        .run(permission.createdAt, row.task_id, permission.leaseId);
      if (row.status === "running") this.recordTransition({ id: randomUUID(), taskId: row.task_id, fromStatus: "running", fromDispatchLease: permission.leaseId,
        toStatus: "waiting_approval", actor: "acp-permission", reason: "aguardando decisao de ferramenta", createdAt: permission.createdAt });
      return this.#insertEvent(permission.executionId, "permission_requested", { permissionId: permission.id, toolCallId: permission.toolCallId,
        title: permission.title, toolKind: permission.toolKind, toolName: permission.toolName,
        locations: permission.locations, requiresElevation: permission.requiresElevation, options: permission.options });
    })();
  }
  getExecutionPermission(permissionId: string): ExecutionPermission | null {
    return mapPermission(this.#db.prepare("SELECT * FROM execution_permissions WHERE id = ?").get(permissionId));
  }
  listExecutionPermissions(executionId: string): ExecutionPermission[] {
    return this.#db.prepare("SELECT * FROM execution_permissions WHERE execution_id = ? ORDER BY rowid")
      .all(executionId).map(mapPermission).filter(isPresent);
  }
  decideExecutionPermission(permissionId: string, optionId: string): { permission: ExecutionPermission; event: ExecutionEvent } | null {
    return this.#db.transaction(() => {
      const permission = this.getExecutionPermission(permissionId);
      if (!permission || permission.status !== "pending" || !permission.options.some((item) => item.id === optionId)) return null;
      const row = this.#db.prepare(`SELECT e.task_id FROM executions e JOIN tasks t ON t.id = e.task_id
        WHERE e.id = ? AND e.lease_id = ? AND e.status = 'running' AND t.dispatch_lease = ? AND t.status = 'waiting_approval'`)
        .get(permission.executionId, permission.leaseId, permission.leaseId) as { task_id: string } | undefined;
      if (!row) return null;
      const resolvedAt = new Date().toISOString();
      const changed = this.#db.prepare(`UPDATE execution_permissions SET status = 'selected', selected_option_id = ?, resolved_at = ?
        WHERE id = ? AND status = 'pending'`).run(optionId, resolvedAt, permissionId);
      if (changed.changes !== 1) return null;
      const remaining = this.#db.prepare("SELECT 1 FROM execution_permissions WHERE execution_id = ? AND status = 'pending' LIMIT 1")
        .get(permission.executionId);
      if (!remaining) {
        this.#db.prepare("UPDATE tasks SET status = 'running', updated_at = ? WHERE id = ? AND dispatch_lease = ?")
          .run(resolvedAt, row.task_id, permission.leaseId);
        this.recordTransition({ id: randomUUID(), taskId: row.task_id, fromStatus: "waiting_approval", fromDispatchLease: permission.leaseId,
          toStatus: "running", actor: "local-operator", reason: "permissao ACP respondida", createdAt: resolvedAt });
      }
      const event = this.#insertEvent(permission.executionId, "permission_resolved", { permissionId, optionId });
      return { permission: { ...permission, status: "selected" as const, selectedOptionId: optionId, resolvedAt }, event };
    })();
  }
  cancelActiveExecution(executionId: string, reason: string): { execution: TaskExecution; event: ExecutionEvent } | null {
    return this.#db.transaction(() => {
      const execution = this.getExecution(executionId);
      if (!execution || !execution.leaseId || !["planned", "running"].includes(execution.status)) return null;
      const task = this.getTask(execution.taskId);
      if (!task || task.dispatchLease !== execution.leaseId || !["planning", "running", "waiting_approval"].includes(task.status)) return null;
      const at = new Date().toISOString();
      this.#db.prepare("UPDATE tasks SET status = 'cancelled', dispatch_lease = NULL, updated_at = ? WHERE id = ? AND dispatch_lease = ?")
        .run(at, task.id, execution.leaseId);
      this.#db.prepare("UPDATE executions SET status = 'cancelled', finished_at = ?, summary = ? WHERE id = ? AND lease_id = ?")
        .run(at, reason, executionId, execution.leaseId);
      this.#db.prepare("UPDATE execution_permissions SET status = 'cancelled', resolved_at = ? WHERE execution_id = ? AND status = 'pending'")
        .run(at, executionId);
      this.recordTransition({ id: randomUUID(), taskId: task.id, fromStatus: task.status, fromDispatchLease: execution.leaseId,
        toStatus: "cancelled", actor: "local-operator", reason, createdAt: at });
      const event = this.#insertEvent(executionId, "cancelled", { reason });
      this.#recordExecution(executionId);
      return { execution: { ...execution, status: "cancelled" as const, finishedAt: at, summary: reason }, event };
    }).immediate();
  }
  recoverInterruptedExecutions(reason: string, actor: "startup" | "shutdown" = "startup"): number {
    return this.#db.transaction(() => {
      const active = this.#db.prepare("SELECT * FROM executions WHERE status IN ('planned', 'running')").all().map(mapExecution).filter(isPresent);
      const at = new Date().toISOString();
      for (const execution of active) {
        if (this.#returnUnsent(execution, actor, at)) continue;
        this.#db.prepare("UPDATE executions SET status = 'failed', finished_at = ?, summary = ? WHERE id = ?")
          .run(at, reason, execution.id);
        const task = this.getTask(execution.taskId);
        const changed = this.#db.prepare(`UPDATE tasks SET status = 'failed', dispatch_lease = NULL, updated_at = ?
          WHERE id = ? AND (dispatch_lease = ? OR (dispatch_lease IS NULL AND ? IS NULL))
          AND status IN ('planning', 'running', 'waiting_approval')`)
          .run(at, execution.taskId, execution.leaseId, execution.leaseId);
        if (task && changed.changes) this.recordTransition({ id: randomUUID(), taskId: task.id, fromStatus: task.status,
          fromDispatchLease: execution.leaseId, toStatus: "failed", actor, reason, createdAt: at });
        this.#db.prepare("UPDATE execution_permissions SET status = 'cancelled', resolved_at = ? WHERE execution_id = ? AND status = 'pending'")
          .run(at, execution.id);
        this.#insertEvent(execution.id, "interrupted", { reason });
        this.#recordExecution(execution.id);
      }
      return active.length;
    }).immediate();
  }
  /**
   * An execution only becomes "running" before its prompt, so a planned one provably sent nothing: its task goes back to
   * where it was, and the attempt is closed as never started. False when that is not the case, or when an automation or a
   * coordination owns the task and closes it by itself. It starts nothing: a new start takes a new lease.
   */
  #returnUnsent(execution: TaskExecution, actor: "startup" | "shutdown", at: string): boolean {
    const task = this.getTask(execution.taskId);
    if (execution.status !== "planned" || execution.startedAt !== null || !execution.leaseId || task?.status !== "planning" || task.dispatchLease !== execution.leaseId
      || task.coordinationRunId || this.isAutomationTask(task.id)) return false;
    const from = this.#db.prepare("SELECT from_status FROM task_transitions WHERE task_id = ? AND to_status = 'planning' ORDER BY rowid DESC LIMIT 1")
      .pluck().get(task.id) as string | undefined;
    // A message to a finished task never makes its previous turn look undone.
    const toStatus = from === "completed" || from === "failed" ? from : "queued" as const;
    const reason = `Não enviada: o Eleazar foi encerrado antes do início, e nada chegou ao provedor. ${toStatus === "queued" ? "A tarefa voltou para a fila; execute-a quando quiser." : "Envie a mensagem de novo."}`;
    // Without a checkout on record, the next start decides the isolation again.
    this.#db.prepare(`UPDATE tasks SET status = ?, dispatch_lease = NULL, waiting_for_slot = 0, updated_at = ?,
      uses_worktree = EXISTS (SELECT 1 FROM task_isolations i WHERE i.task_id = tasks.id) WHERE id = ? AND dispatch_lease = ?`).run(toStatus, at, task.id, execution.leaseId);
    this.#db.prepare("UPDATE executions SET status = 'cancelled', finished_at = ?, summary = ? WHERE id = ?").run(at, reason, execution.id);
    this.recordTransition({ id: randomUUID(), taskId: task.id, fromStatus: task.status, fromDispatchLease: execution.leaseId, toStatus, actor, reason, createdAt: at });
    this.#insertEvent(execution.id, "cancelled", { reason, notSent: true });
    this.#recordExecution(execution.id);
    return true;
  }

  listTaskWorktrees(taskId: string): TaskWorktree[] { return this.#checkouts("task_worktrees", taskId); }
  listTaskIsolations(taskId: string): TaskWorktree[] { return this.#checkouts("task_isolations", taskId); }
  #checkouts(table: "task_worktrees" | "task_isolations", taskId: string): TaskWorktree[] {
    return (this.#db.prepare(`SELECT w.* FROM ${table} w LEFT JOIN task_directory_scopes scope
      ON scope.task_id = w.task_id AND scope.directory_id = w.directory_id WHERE w.task_id = ? ORDER BY scope.position`).all(taskId) as Row[])
      .map((item) => ({ taskId: stringValue(item, "task_id"), directoryId: stringValue(item, "directory_id"), path: stringValue(item, "path"),
        branch: stringValue(item, "branch"), baseCommit: nullableString(item, "base_commit"), createdAt: stringValue(item, "created_at") }));
  }
  deleteTaskWorktree(taskId: string, directoryId: string): void {
    this.#db.transaction(() => {
      const removed = this.#db.prepare("SELECT path FROM task_worktrees WHERE task_id = ? AND directory_id = ?").get(taskId, directoryId) as { path: string } | undefined;
      this.#db.prepare("DELETE FROM task_worktrees WHERE task_id = ? AND directory_id = ?").run(taskId, directoryId);
      const [remaining] = this.listTaskWorktrees(taskId);
      if (remaining) {
        // The task is still isolated; only a path that no longer exists stops being shown.
        this.#db.prepare("UPDATE tasks SET worktree_path = ? WHERE id = ? AND worktree_path = ? AND dispatch_lease IS NULL").run(remaining.path, taskId, removed?.path ?? null);
        return;
      }
      this.#db.prepare("UPDATE tasks SET worktree_path = NULL, uses_worktree = CASE WHEN area_id IS NULL THEN 0 ELSE uses_worktree END WHERE id = ? AND dispatch_lease IS NULL").run(taskId);
    })();
  }
  upsertTaskPullRequest(pullRequest: TaskPullRequest): void {
    this.#db.prepare(`INSERT OR REPLACE INTO task_pull_requests (task_id, directory_id, head_branch, number, url, title, state, is_draft,
      review_decision, mergeable, checks_json, fetched_at) VALUES (@taskId, @directoryId, @headBranch, @number, @url, @title, @state, @isDraft,
      @reviewDecision, @mergeable, @checksJson, @fetchedAt)`).run({ ...pullRequest, isDraft: pullRequest.isDraft ? 1 : 0, checksJson: JSON.stringify(pullRequest.checks) });
  }
  listTaskPullRequests(taskId?: string): TaskPullRequest[] {
    const rows = (taskId
      ? this.#db.prepare("SELECT * FROM task_pull_requests WHERE task_id = ? ORDER BY rowid").all(taskId)
      : this.#db.prepare("SELECT * FROM task_pull_requests ORDER BY rowid").all()) as Row[];
    return rows.map((item) => ({ taskId: stringValue(item, "task_id"), directoryId: stringValue(item, "directory_id"), headBranch: stringValue(item, "head_branch"),
      number: Number(item.number), url: stringValue(item, "url"), title: stringValue(item, "title"), state: stringValue(item, "state") as TaskPullRequest["state"],
      isDraft: Boolean(item.is_draft), reviewDecision: nullableString(item, "review_decision") as TaskPullRequest["reviewDecision"],
      mergeable: stringValue(item, "mergeable") as TaskPullRequest["mergeable"], checks: JSON.parse(stringValue(item, "checks_json")) as TaskPullRequest["checks"],
      fetchedAt: stringValue(item, "fetched_at") }));
  }
  getAutonomy(projectId: string | null): AutonomyPolicy | null {
    const row = this.#db.prepare("SELECT policy_json FROM autonomy_settings WHERE scope = ?").get(projectId ?? "") as { policy_json: string } | undefined;
    return row ? parseAutonomy(JSON.parse(row.policy_json)) : null;
  }

  saveAutonomy(projectId: string | null, policy: AutonomyPolicy | null): void {
    if (policy === null) {
      this.#db.prepare("DELETE FROM autonomy_settings WHERE scope = ?").run(projectId ?? "");
      return;
    }
    this.#db.prepare(`INSERT INTO autonomy_settings (scope, project_id, policy_json) VALUES (?, ?, ?)
      ON CONFLICT(scope) DO UPDATE SET policy_json = excluded.policy_json`).run(projectId ?? "", projectId, JSON.stringify(parseAutonomy(policy)));
  }

  getAreaAutonomy(areaId: string): AutonomyPolicy | null {
    const row = this.#db.prepare("SELECT policy_json FROM area_autonomy_settings WHERE area_id = ?").get(areaId) as { policy_json: string } | undefined;
    return row ? parseAutonomy(JSON.parse(row.policy_json)) : null;
  }

  saveAreaAutonomy(areaId: string, policy: AutonomyPolicy | null): void {
    if (policy === null) {
      this.#db.prepare("DELETE FROM area_autonomy_settings WHERE area_id = ?").run(areaId);
      return;
    }
    this.#db.prepare(`INSERT INTO area_autonomy_settings (area_id, policy_json) VALUES (?, ?)
      ON CONFLICT(area_id) DO UPDATE SET policy_json = excluded.policy_json`).run(areaId, JSON.stringify(parseAutonomy(policy)));
  }

  getPurposeDefaults(projectId: string | null): PurposeDefaults {
    const row = this.#db.prepare("SELECT defaults_json FROM purpose_defaults WHERE scope = ?").get(projectId ?? "") as { defaults_json: string } | undefined;
    return row ? JSON.parse(row.defaults_json) as PurposeDefaults : {};
  }

  savePurposeDefaults(projectId: string | null, defaults: PurposeDefaults): void {
    this.#db.prepare(`INSERT INTO purpose_defaults (scope, project_id, defaults_json) VALUES (?, ?, ?)
      ON CONFLICT(scope) DO UPDATE SET defaults_json = excluded.defaults_json`).run(projectId ?? "", projectId, JSON.stringify(defaults));
  }

  /** A record that cannot be read stops the task instead of running it without the restriction. */
  getExecutionSettings(projectId: string | null): ExecutionSettings {
    const row = this.#db.prepare("SELECT settings_json FROM execution_preferences WHERE scope = ?").get(projectId ?? "") as { settings_json: string } | undefined;
    return row ? parseExecutionSettings(JSON.parse(row.settings_json)) : {};
  }

  saveExecutionSettings(projectId: string | null, settings: ExecutionSettings | null): void {
    const value = parseExecutionSettings(settings ?? {});
    if (!Object.keys(value).length) {
      this.#db.prepare("DELETE FROM execution_preferences WHERE scope = ?").run(projectId ?? "");
      return;
    }
    this.#db.prepare(`INSERT INTO execution_preferences (scope, project_id, settings_json) VALUES (?, ?, ?)
      ON CONFLICT(scope) DO UPDATE SET settings_json = excluded.settings_json`).run(projectId ?? "", projectId, JSON.stringify(value));
  }

  getProviderPreferences(providerId: string): ProviderPreferences | null {
    const row = this.#db.prepare("SELECT * FROM provider_settings WHERE provider_id = ?").get(providerId) as Row | undefined;
    return row ? mapPreferences(row) : null;
  }
  saveProviderPreferences(providerId: string, preferences: ProviderPreferences, updatedAt: string): void {
    this.#db.prepare(`INSERT INTO provider_settings (provider_id, enabled, automatic, executable_path, default_model, daily_token_budget, updated_at)
      VALUES (@providerId, @enabled, @automatic, @executablePath, @defaultModel, @dailyTokenBudget, @updatedAt)
      ON CONFLICT(provider_id) DO UPDATE SET enabled = excluded.enabled, automatic = excluded.automatic,
        executable_path = excluded.executable_path, default_model = excluded.default_model, daily_token_budget = excluded.daily_token_budget, updated_at = excluded.updated_at`)
      .run({ ...preferences, dailyTokenBudget: preferences.dailyTokenBudget ?? null, enabled: preferences.enabled ? 1 : 0, automatic: preferences.automatic ? 1 : 0, providerId, updatedAt });
  }
  createOutboundAction(action: TaskOutboundAction): void {
    this.#db.prepare(`INSERT INTO task_outbound_actions (id, task_id, kind, status, title, body, targets_json, result, requested_by, created_at, decided_at, finished_at)
      VALUES (@id, @taskId, @kind, @status, @title, @body, @targetsJson, @result, @requestedBy, @createdAt, @decidedAt, @finishedAt)`)
      .run({ ...action, targetsJson: JSON.stringify(action.targets) });
  }
  getOutboundAction(id: string): TaskOutboundAction | null {
    return mapOutboundAction(this.#db.prepare("SELECT * FROM task_outbound_actions WHERE id = ?").get(id));
  }
  listOutboundActions(taskId?: string): TaskOutboundAction[] {
    const rows = taskId
      ? this.#db.prepare("SELECT * FROM task_outbound_actions WHERE task_id = ? ORDER BY rowid DESC").all(taskId)
      : this.#db.prepare("SELECT * FROM task_outbound_actions ORDER BY rowid DESC").all();
    return rows.map(mapOutboundAction).filter(isPresent);
  }
  listActiveOutboundActions(): TaskOutboundAction[] {
    return this.#db.prepare("SELECT * FROM task_outbound_actions WHERE status IN ('pending', 'running') ORDER BY rowid DESC").all().map(mapOutboundAction).filter(isPresent);
  }
  updateOutboundAction(id: string, fromStatus: TaskOutboundAction["status"], patch: Pick<TaskOutboundAction, "status"> & Partial<Pick<TaskOutboundAction, "result" | "decidedAt" | "finishedAt" | "targets">>): TaskOutboundAction | null {
    const result = this.#db.prepare(`UPDATE task_outbound_actions SET status = @status, result = COALESCE(@result, result),
      targets_json = COALESCE(@targetsJson, targets_json), decided_at = COALESCE(@decidedAt, decided_at), finished_at = COALESCE(@finishedAt, finished_at) WHERE id = @id AND status = @fromStatus`)
      .run({ id, fromStatus, status: patch.status, result: patch.result ?? null, targetsJson: patch.targets ? JSON.stringify(patch.targets) : null, decidedAt: patch.decidedAt ?? null, finishedAt: patch.finishedAt ?? null });
    return result.changes === 1 ? this.getOutboundAction(id) : null;
  }

  /** Immediate, so what `operation` reads cannot be changed by another writer before it writes. */
  changeCatalog<T>(operation: () => T): T { return this.#db.transaction(operation).immediate(); }
  listCatalogUses(): CatalogUse[] {
    const active = "(t.dispatch_lease IS NOT NULL OR t.status IN ('planning', 'running', 'waiting_approval'))";
    const named = "r.type = 'object' AND json_extract(r.value, '$.kind') IN ('skill', 'profile')";
    // One damaged message must not stop the catalog from working.
    const valid = (column: string, empty: string) => `CASE WHEN json_valid(${column}) THEN ${column} ELSE '${empty}' END`;
    const rows = this.#db.prepare(`
      SELECT 'task' AS source, t.id AS source_id, t.agent_profile_id AS item_id, ${active} AS active FROM tasks t WHERE t.agent_profile_id IS NOT NULL
      UNION ALL SELECT 'task', t.id, s.value, ${active} FROM tasks t, json_each(t.skill_ids_json) s
      UNION ALL SELECT 'message', m.id, json_extract(r.value, '$.id'), 0 FROM conversation_messages m, json_each(${valid("m.context_json", "{}")}, '$.references') r WHERE ${named}
      UNION ALL SELECT 'proposal', json_extract(p.value, '$.id'), json_extract(r.value, '$.id'), 0
        FROM conversation_messages m, json_each(${valid("m.proposals_json", "[]")}) p, json_each(CASE WHEN p.type = 'object' THEN p.value ELSE '{}' END, '$.references') r WHERE ${named}`).all() as Array<{ source: CatalogUse["source"]; source_id: string; item_id: string; active: number }>;
    return rows.map((row) => ({ source: row.source, sourceId: row.source_id, itemId: row.item_id, active: Boolean(row.active) }));
  }
  saveSkill(skill: Skill): void {
    this.#db.prepare(`INSERT INTO skills (id, slug, name, description, content, source, source_path, support_files_json, imported_hash, created_at, updated_at)
      VALUES (@id, @slug, @name, @description, @content, @source, @sourcePath, @supportFilesJson, @importedHash, @createdAt, @updatedAt)
      ON CONFLICT(id) DO UPDATE SET slug = excluded.slug, name = excluded.name, description = excluded.description, content = excluded.content,
        source = excluded.source, source_path = excluded.source_path, support_files_json = excluded.support_files_json,
        imported_hash = excluded.imported_hash, updated_at = excluded.updated_at`).run({ ...skill, supportFilesJson: JSON.stringify(skill.supportFiles) });
  }
  getSkill(id: string): Skill | null { return mapSkill(this.#db.prepare("SELECT * FROM skills WHERE id = ?").get(id)); }
  listSkills(): Skill[] { return this.#db.prepare("SELECT * FROM skills ORDER BY name COLLATE NOCASE, source").all().map(mapSkill).filter(isPresent); }
  deleteSkill(id: string): boolean { return this.#db.prepare("DELETE FROM skills WHERE id = ?").run(id).changes === 1; }
  excludeSkillSource(sourcePath: string, createdAt: string): void {
    this.#db.prepare("INSERT OR IGNORE INTO skill_import_exclusions (source_path, created_at) VALUES (?, ?)").run(sourcePath, createdAt);
  }
  listExcludedSkillSources(): string[] {
    return (this.#db.prepare("SELECT source_path FROM skill_import_exclusions").all() as Array<{ source_path: string }>).map((row) => row.source_path);
  }
  saveAgentProfile(profile: AgentProfile): void {
    this.#db.prepare(`INSERT INTO agent_profiles (id, name, role, instructions, skill_ids_json, provider, model, created_at, updated_at)
      VALUES (@id, @name, @role, @instructions, @skillIdsJson, @provider, @model, @createdAt, @updatedAt)
      ON CONFLICT(id) DO UPDATE SET name = excluded.name, role = excluded.role, instructions = excluded.instructions, skill_ids_json = excluded.skill_ids_json,
        provider = excluded.provider, model = excluded.model, updated_at = excluded.updated_at`).run({ ...profile, skillIdsJson: JSON.stringify(profile.skillIds) });
  }
  getAgentProfile(id: string): AgentProfile | null { return mapAgentProfile(this.#db.prepare("SELECT * FROM agent_profiles WHERE id = ?").get(id)); }
  listAgentProfiles(): AgentProfile[] { return this.#db.prepare("SELECT * FROM agent_profiles ORDER BY name COLLATE NOCASE").all().map(mapAgentProfile).filter(isPresent); }
  deleteAgentProfile(id: string): boolean { return this.#db.prepare("DELETE FROM agent_profiles WHERE id = ?").run(id).changes === 1; }
  setTaskPinned(taskId: string, pinnedAt: string | null): ControlRoomTask | null {
    this.#db.prepare("UPDATE tasks SET pinned_at = ? WHERE id = ?").run(pinnedAt, taskId);
    return this.getTask(taskId);
  }
  deleteTask(taskId: string): boolean {
    const removed = this.#db.transaction(() => {
      const images = this.#db.prepare("SELECT image_id FROM task_input_images WHERE task_id = ?").all(taskId) as Array<{ image_id: string }>;
      const executions = "SELECT id FROM executions WHERE task_id = @taskId";
      for (const table of ["execution_events", "execution_logs", "execution_permissions", "execution_file_changes", "execution_feedback"]) {
        this.#db.prepare(`DELETE FROM ${table} WHERE execution_id IN (${executions})`).run({ taskId });
      }
      for (const table of ["executions", "delegation_decisions", "task_transitions", "task_worktrees", "task_isolations", "task_pull_requests", "task_outbound_actions", "task_directory_scopes"]) {
        this.#db.prepare(`DELETE FROM ${table} WHERE task_id = @taskId`).run({ taskId });
      }
      return this.#db.prepare("DELETE FROM tasks WHERE id = @taskId").run({ taskId }).changes === 1 ? images : null;
    }).immediate();
    for (const { image_id } of removed ?? []) {
      try { removePrivateImage(this.#taskImageDirectory(), image_id); } catch { /* Retry orphan cleanup on startup. */ }
    }
    return removed !== null;
  }
  createTaskTemplate(template: TaskTemplate): void {
    this.#db.prepare(`INSERT INTO task_templates (id, name, title, prompt, kind, priority, project_id, created_at)
      VALUES (@id, @name, @title, @prompt, @kind, @priority, @projectId, @createdAt)`).run(template);
  }
  listTaskTemplates(): TaskTemplate[] {
    return (this.#db.prepare("SELECT * FROM task_templates ORDER BY name COLLATE NOCASE").all() as Row[]).map((item) => ({
      id: stringValue(item, "id"), name: stringValue(item, "name"), title: stringValue(item, "title"), prompt: stringValue(item, "prompt"),
      kind: nullableString(item, "kind") as TaskTemplate["kind"], priority: stringValue(item, "priority") as TaskTemplate["priority"],
      projectId: nullableString(item, "project_id"), createdAt: stringValue(item, "created_at") }));
  }
  deleteTaskTemplate(id: string): boolean {
    return this.#db.prepare("DELETE FROM task_templates WHERE id = ?").run(id).changes === 1;
  }

  #executionIdFor(taskId: string, leaseId: string): string {
    return stringValue(this.#db.prepare("SELECT id FROM executions WHERE task_id = ? AND lease_id = ?").get(taskId, leaseId) as Row, "id");
  }

  #insertEvent(executionId: string, kind: string, payload: Record<string, unknown>): ExecutionEvent {
    const sequence = (this.#db.prepare("SELECT COALESCE(MAX(sequence), 0) + 1 AS next FROM execution_events WHERE execution_id = ?")
      .get(executionId) as { next: number }).next;
    const event: ExecutionEvent = { executionId, sequence, id: `${executionId}:${sequence}`, kind, payload, createdAt: new Date().toISOString() };
    this.#db.prepare(`INSERT INTO execution_events (execution_id, sequence, kind, payload_json, created_at)
      VALUES (@executionId, @sequence, @kind, @payloadJson, @createdAt)`)
      .run({ ...event, payloadJson: JSON.stringify(payload) });
    return event;
  }

  /**
   * Version 1: everything that existed before the schema had a number. It completes a database of
   * any earlier release, so each statement still checks what is already there. Frozen: a new column
   * or table is a new step in control-room-migrations.ts.
   */
  #createBaseSchema(): void {
    this.#db.exec(`
      CREATE TABLE IF NOT EXISTS projects (id TEXT PRIMARY KEY, name TEXT NOT NULL, path TEXT NOT NULL UNIQUE, created_at TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS project_briefs (project_id TEXT PRIMARY KEY REFERENCES projects(id) ON DELETE CASCADE,
        objective TEXT NOT NULL, decisions TEXT NOT NULL, next_steps TEXT NOT NULL, source_task_ids_json TEXT NOT NULL,
        revision TEXT NOT NULL, updated_at TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS project_directories (id TEXT PRIMARY KEY, project_id TEXT NOT NULL REFERENCES projects(id), name TEXT NOT NULL,
        path TEXT NOT NULL, position INTEGER NOT NULL, is_git_repository INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL,
        UNIQUE(project_id, path), UNIQUE(project_id, position));
      CREATE TABLE IF NOT EXISTS task_directory_scopes (task_id TEXT NOT NULL REFERENCES tasks(id), directory_id TEXT NOT NULL REFERENCES project_directories(id),
        position INTEGER NOT NULL, PRIMARY KEY(task_id, directory_id), UNIQUE(task_id, position));
      CREATE TABLE IF NOT EXISTS tasks (id TEXT PRIMARY KEY, project_id TEXT NOT NULL REFERENCES projects(id), title TEXT NOT NULL,
        prompt TEXT NOT NULL, priority TEXT NOT NULL, status TEXT NOT NULL, kind TEXT NOT NULL, worktree_path TEXT, dispatch_lease TEXT,
        created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS task_input_images (task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
        position INTEGER NOT NULL, provider TEXT NOT NULL, mime_type TEXT NOT NULL, image_id TEXT NOT NULL UNIQUE, size_bytes INTEGER NOT NULL, sha256 TEXT NOT NULL,
        PRIMARY KEY (task_id, position));
      CREATE TABLE IF NOT EXISTS executions (id TEXT PRIMARY KEY, task_id TEXT NOT NULL REFERENCES tasks(id), lease_id TEXT, provider TEXT,
        status TEXT NOT NULL, started_at TEXT, finished_at TEXT, summary TEXT, output TEXT, usage_json TEXT);
      CREATE TABLE IF NOT EXISTS execution_logs (id TEXT PRIMARY KEY, execution_id TEXT NOT NULL REFERENCES executions(id),
        level TEXT NOT NULL, message TEXT NOT NULL, created_at TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS execution_events (execution_id TEXT NOT NULL REFERENCES executions(id), sequence INTEGER NOT NULL,
        kind TEXT NOT NULL, payload_json TEXT NOT NULL, created_at TEXT NOT NULL, PRIMARY KEY(execution_id, sequence));
      CREATE TABLE IF NOT EXISTS execution_permissions (id TEXT PRIMARY KEY, execution_id TEXT NOT NULL REFERENCES executions(id),
        lease_id TEXT NOT NULL, tool_call_id TEXT NOT NULL, title TEXT NOT NULL, tool_kind TEXT, tool_name TEXT,
        locations_json TEXT NOT NULL DEFAULT '[]', requires_elevation INTEGER NOT NULL DEFAULT 0, options_json TEXT NOT NULL,
        status TEXT NOT NULL, selected_option_id TEXT, created_at TEXT NOT NULL, resolved_at TEXT);
      CREATE TABLE IF NOT EXISTS execution_file_changes (id TEXT PRIMARY KEY, execution_id TEXT NOT NULL REFERENCES executions(id),
        directory_id TEXT NOT NULL REFERENCES project_directories(id), path TEXT NOT NULL, kind TEXT NOT NULL,
        additions INTEGER, deletions INTEGER, UNIQUE(execution_id, directory_id, path));
      CREATE TABLE IF NOT EXISTS delegation_decisions (id TEXT PRIMARY KEY, task_id TEXT NOT NULL REFERENCES tasks(id), selected_provider TEXT,
        reason TEXT NOT NULL, candidates_json TEXT NOT NULL, actions_json TEXT NOT NULL, created_at TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS task_transitions (id TEXT PRIMARY KEY, task_id TEXT NOT NULL REFERENCES tasks(id), from_status TEXT NOT NULL, from_lease TEXT,
        to_status TEXT NOT NULL, actor TEXT NOT NULL, reason TEXT, created_at TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS task_worktrees (task_id TEXT NOT NULL REFERENCES tasks(id), directory_id TEXT NOT NULL REFERENCES project_directories(id),
        path TEXT NOT NULL, branch TEXT NOT NULL, base_commit TEXT, created_at TEXT NOT NULL, PRIMARY KEY(task_id, directory_id));
      CREATE TABLE IF NOT EXISTS task_pull_requests (task_id TEXT NOT NULL REFERENCES tasks(id), directory_id TEXT NOT NULL REFERENCES project_directories(id),
        head_branch TEXT NOT NULL, number INTEGER NOT NULL, url TEXT NOT NULL, title TEXT NOT NULL, state TEXT NOT NULL, is_draft INTEGER NOT NULL DEFAULT 0,
        review_decision TEXT, mergeable TEXT NOT NULL, checks_json TEXT NOT NULL, fetched_at TEXT NOT NULL, PRIMARY KEY(task_id, directory_id));
      CREATE TABLE IF NOT EXISTS task_outbound_actions (id TEXT PRIMARY KEY, task_id TEXT NOT NULL REFERENCES tasks(id), kind TEXT NOT NULL,
        status TEXT NOT NULL, title TEXT, body TEXT, targets_json TEXT NOT NULL, result TEXT, requested_by TEXT NOT NULL,
        created_at TEXT NOT NULL, decided_at TEXT, finished_at TEXT);
      CREATE TABLE IF NOT EXISTS skills (id TEXT PRIMARY KEY, slug TEXT NOT NULL, name TEXT NOT NULL, description TEXT NOT NULL DEFAULT '',
        content TEXT NOT NULL, source TEXT NOT NULL, source_path TEXT UNIQUE, support_files_json TEXT NOT NULL DEFAULT '[]', imported_hash TEXT,
        created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS skill_import_exclusions (source_path TEXT PRIMARY KEY, created_at TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS agent_profiles (id TEXT PRIMARY KEY, name TEXT NOT NULL, role TEXT NOT NULL DEFAULT '', instructions TEXT NOT NULL DEFAULT '',
        skill_ids_json TEXT NOT NULL DEFAULT '[]', provider TEXT, model TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS task_templates (id TEXT PRIMARY KEY, name TEXT NOT NULL, title TEXT NOT NULL DEFAULT '', prompt TEXT NOT NULL,
        kind TEXT, priority TEXT NOT NULL, project_id TEXT REFERENCES projects(id), created_at TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS execution_settings (id INTEGER PRIMARY KEY CHECK (id = 1), limits_json TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS autonomy_settings (scope TEXT PRIMARY KEY, project_id TEXT REFERENCES projects(id) ON DELETE CASCADE,
        policy_json TEXT NOT NULL, CHECK (scope = COALESCE(project_id, '')));
      CREATE TABLE IF NOT EXISTS purpose_defaults (scope TEXT PRIMARY KEY, project_id TEXT REFERENCES projects(id) ON DELETE CASCADE,
        defaults_json TEXT NOT NULL, CHECK (scope = COALESCE(project_id, '')));
      CREATE TABLE IF NOT EXISTS provider_settings (provider_id TEXT PRIMARY KEY, enabled INTEGER NOT NULL, automatic INTEGER NOT NULL,
        executable_path TEXT, default_model TEXT, updated_at TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS conversations (id TEXT PRIMARY KEY, title TEXT NOT NULL, project_id TEXT REFERENCES projects(id) ON DELETE SET NULL,
        created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS conversation_messages (id TEXT PRIMARY KEY, conversation_id TEXT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
        role TEXT NOT NULL, mode TEXT NOT NULL, kind TEXT NOT NULL, content TEXT NOT NULL, proposals_json TEXT NOT NULL DEFAULT '[]',
        status TEXT NOT NULL, error TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS conversation_messages_by_conversation ON conversation_messages(conversation_id, created_at);
      CREATE TABLE IF NOT EXISTS conversation_images (id TEXT PRIMARY KEY, conversation_id TEXT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
        name TEXT NOT NULL, mime_type TEXT NOT NULL, size_bytes INTEGER NOT NULL, sha256 TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS conversation_images_by_conversation ON conversation_images(conversation_id);
      CREATE TABLE IF NOT EXISTS conversation_events (conversation_id TEXT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE, sequence INTEGER NOT NULL,
        kind TEXT NOT NULL, payload_json TEXT NOT NULL, created_at TEXT NOT NULL, PRIMARY KEY(conversation_id, sequence));
    `);
    this.#db.exec(`CREATE TABLE IF NOT EXISTS conversation_space_settings (
      space TEXT PRIMARY KEY, model TEXT, default_mode TEXT NOT NULL, updated_at TEXT NOT NULL)`);
    this.#addColumnIfMissing("conversations", "space", "TEXT NOT NULL DEFAULT 'code'");
    this.#db.exec(`CREATE TABLE IF NOT EXISTS project_areas (
      id TEXT PRIMARY KEY, project_id TEXT NOT NULL REFERENCES projects(id),
      directory_id TEXT NOT NULL, name TEXT NOT NULL, path TEXT NOT NULL, root_identity TEXT NOT NULL,
      UNIQUE (project_id, directory_id, path))`);
    this.#addColumnIfMissing("project_areas", "archived_at", "TEXT");
    this.#db.exec(`CREATE TABLE IF NOT EXISTS area_autonomy_settings (
      area_id TEXT PRIMARY KEY REFERENCES project_areas(id) ON DELETE CASCADE,
      policy_json TEXT NOT NULL)`);
    // Deleted with their conversation. One run per revision is also a guard against a repeated approval.
    this.#db.exec(`CREATE TABLE IF NOT EXISTS coordinations (
      id TEXT PRIMARY KEY, conversation_id TEXT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
      revision INTEGER NOT NULL, status TEXT NOT NULL, data_json TEXT NOT NULL, created_at TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS coordinations_by_conversation ON coordinations(conversation_id, created_at);
      CREATE TABLE IF NOT EXISTS coordination_runs (
      id TEXT PRIMARY KEY, coordination_id TEXT NOT NULL REFERENCES coordinations(id) ON DELETE CASCADE,
      revision INTEGER NOT NULL, data_json TEXT NOT NULL, UNIQUE (coordination_id, revision))`);
    // Additive: the notes in project_briefs are untouched. Every version of a memory stays in project_memory_versions.
    this.#db.exec(`CREATE TABLE IF NOT EXISTS project_memories (
      id TEXT PRIMARY KEY, project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE, area_id TEXT REFERENCES project_areas(id),
      fingerprint TEXT NOT NULL, origin TEXT NOT NULL, status TEXT NOT NULL, version INTEGER NOT NULL, data_json TEXT NOT NULL,
      UNIQUE (project_id, origin));
      CREATE UNIQUE INDEX IF NOT EXISTS project_memories_by_text ON project_memories(project_id, COALESCE(area_id, ''), fingerprint);
      CREATE TABLE IF NOT EXISTS project_memory_versions (
      memory_id TEXT NOT NULL REFERENCES project_memories(id) ON DELETE CASCADE, version INTEGER NOT NULL, data_json TEXT NOT NULL,
      PRIMARY KEY (memory_id, version))`);
    // Additive: decisions recorded before the routing intelligence keep a null record and are never reinterpreted.
    this.#db.exec(`CREATE TABLE IF NOT EXISTS routing_settings (scope TEXT PRIMARY KEY, project_id TEXT REFERENCES projects(id) ON DELETE CASCADE,
      settings_json TEXT NOT NULL, CHECK (scope = COALESCE(project_id, '')));
      CREATE TABLE IF NOT EXISTS execution_feedback (execution_id TEXT PRIMARY KEY REFERENCES executions(id), rating TEXT NOT NULL, updated_at TEXT NOT NULL)`);
    this.#addColumnIfMissing("delegation_decisions", "routing_json", "TEXT");
    // Additive: outlives task_worktrees, so removing a checkout never makes the task look like one that runs in place.
    this.#db.exec(`CREATE TABLE IF NOT EXISTS task_isolations (task_id TEXT NOT NULL REFERENCES tasks(id), directory_id TEXT NOT NULL,
      path TEXT NOT NULL, branch TEXT NOT NULL, base_commit TEXT, created_at TEXT NOT NULL, PRIMARY KEY(task_id, directory_id));
      INSERT OR IGNORE INTO task_isolations (task_id, directory_id, path, branch, base_commit, created_at)
      SELECT task_id, directory_id, path, branch, base_commit, created_at FROM task_worktrees`);
    // Never clear the area on a conversation; a missing binding must fail closed.
    this.#addColumnIfMissing("conversations", "area_id", "TEXT");
    this.#addColumnIfMissing("conversation_messages", "model", "TEXT");
    this.#addColumnIfMissing("conversation_messages", "provider", "TEXT");
    this.#addColumnIfMissing("conversation_messages", "usage_json", "TEXT");
    this.#addColumnIfMissing("projects", "isolation", "TEXT NOT NULL DEFAULT 'worktree'");
    this.#addColumnIfMissing("conversation_messages", "context_json", "TEXT NOT NULL DEFAULT '{}'");
    this.#addColumnIfMissing("projects", "auto_delegate", "INTEGER NOT NULL DEFAULT 0");
    this.#addColumnIfMissing("provider_settings", "daily_token_budget", "INTEGER");
    this.#addColumnIfMissing("tasks", "waiting_for_slot", "INTEGER NOT NULL DEFAULT 0");
    this.#addColumnIfMissing("executions", "prompt", "TEXT");
    this.#addColumnIfMissing("tasks", "dispatch_lease", "TEXT");
    this.#addColumnIfMissing("tasks", "target_directory_id", "TEXT");
    this.#addColumnIfMissing("tasks", "area_id", "TEXT REFERENCES project_areas(id)");
    this.#addColumnIfMissing("tasks", "uses_worktree", "INTEGER NOT NULL DEFAULT 0");
    this.#addColumnIfMissing("tasks", "comparison_id", "TEXT");
    this.#addColumnIfMissing("tasks", "pinned_at", "TEXT");
    this.#addColumnIfMissing("tasks", "agent_profile_id", "TEXT");
    this.#addColumnIfMissing("tasks", "profile_guidance_only", "INTEGER NOT NULL DEFAULT 0");
    this.#addColumnIfMissing("tasks", "skill_ids_json", "TEXT");
    this.#addColumnIfMissing("tasks", "coordination_run_id", "TEXT");
    this.#addColumnIfMissing("executions", "lease_id", "TEXT");
    this.#addColumnIfMissing("executions", "output", "TEXT");
    this.#addColumnIfMissing("executions", "usage_json", "TEXT");
    // Only rows older than the column are legacy; an execution interrupted before it had a transport stays without one.
    if (this.#addColumnIfMissing("executions", "transport", "TEXT")) {
      this.#db.exec("UPDATE executions SET transport = 'legacy' WHERE provider IS NOT NULL");
    }
    this.#addColumnIfMissing("executions", "model", "TEXT");
    this.#addColumnIfMissing("executions", "session_id", "TEXT");
    this.#addColumnIfMissing("task_transitions", "from_lease", "TEXT");
    this.#migrateLegacyProjectDirectories();
    this.#db.exec(`UPDATE tasks SET target_directory_id = (
      SELECT id FROM project_directories WHERE project_id = tasks.project_id ORDER BY position LIMIT 1
    ) WHERE target_directory_id IS NULL`);
    this.#migrateLegacyTaskDirectoryScopes();
  }
  finishExecution(taskId: string, leaseId: string, provider: import("../core/contracts.js").ProviderName, status: "completed" | "failed", transition: TaskTransition, summary: string, output: string, files: readonly ExecutionFileChange[], log: ExecutionLog, usage: import("../core/contracts.js").TokenUsage | undefined = undefined): ControlRoomTask | null {
    return this.#db.transaction(() => {
      const current = this.getTask(taskId);
      if (!current || !["running", "waiting_approval"].includes(current.status) || current.dispatchLease !== leaseId) {
        // Cancelled or interrupted before: the result is refused as always, and only what it consumed is kept, in the new record.
        const closed = usage && this.#db.prepare("SELECT id FROM executions WHERE task_id = ? AND lease_id = ?").get(taskId, leaseId) as Row | undefined;
        if (closed && usage) this.addConsumptionUsage(consumptionId("execution", stringValue(closed, "id")), usage);
        return null;
      }
      const finished = { ...current, status, dispatchLease: null, updatedAt: transition.createdAt };
      const task = this.#db.prepare(`UPDATE tasks SET status = @status, dispatch_lease = NULL, updated_at = @updatedAt
        WHERE id = @id AND status IN ('running', 'waiting_approval') AND dispatch_lease = @leaseId`).run({ ...finished, leaseId });
      if (task.changes !== 1) return null;
      const execution = this.#db.prepare(`UPDATE executions SET provider = @provider, status = @status, finished_at = @finishedAt, summary = @summary, output = @output, usage_json = @usageJson
        WHERE task_id = @taskId AND lease_id = @leaseId AND status = 'running'`).run({ taskId, leaseId, provider, status, finishedAt: transition.createdAt, summary, output, usageJson: usage ? JSON.stringify(usage) : null });
      if (execution.changes !== 1) throw new Error("Execucao em andamento nao encontrada.");
      const executionId = this.#executionIdFor(taskId, leaseId);
      const insertFile = this.#db.prepare(`INSERT OR REPLACE INTO execution_file_changes
        (id, execution_id, directory_id, path, kind, additions, deletions)
        VALUES (@id, @executionId, @directoryId, @path, @kind, @additions, @deletions)`);
      for (const file of files) insertFile.run({ ...file, executionId });
      this.recordTransition(transition);
      this.appendLog(log);
      this.#db.prepare("UPDATE execution_permissions SET status = 'cancelled', resolved_at = ? WHERE execution_id = ? AND status = 'pending'")
        .run(transition.createdAt, executionId);
      this.#insertEvent(executionId, status, { summary });
      this.#recordExecution(executionId);
      return finished;
    }).immediate();
  }

  #directoriesFor(projectId: string): LocalProjectDirectory[] {
    return this.#db.prepare("SELECT * FROM project_directories WHERE project_id = ? ORDER BY position").all(projectId).map(mapDirectory).filter(isPresent);
  }

  #taskBranch(taskId: string): string | null {
    const row = this.#db.prepare("SELECT branch FROM task_worktrees WHERE task_id = ? LIMIT 1").get(taskId) as { branch: string } | undefined;
    return row?.branch ?? null;
  }

  #taskDirectoryIds(taskId: string): string[] {
    return (this.#db.prepare("SELECT directory_id FROM task_directory_scopes WHERE task_id = ? ORDER BY position").all(taskId) as Array<{ directory_id: string }>)
      .map((scope) => scope.directory_id);
  }

  #replaceTaskDirectoryScope(taskId: string, directoryIds: readonly string[]): void {
    this.#db.prepare("DELETE FROM task_directory_scopes WHERE task_id = ?").run(taskId);
    const insert = this.#db.prepare("INSERT INTO task_directory_scopes (task_id, directory_id, position) VALUES (?, ?, ?)");
    directoryIds.forEach((directoryId, position) => insert.run(taskId, directoryId, position));
  }

  #migrateLegacyProjectDirectories(): void {
    const legacyProjects = this.#db.prepare(`SELECT p.* FROM projects p WHERE NOT EXISTS (
      SELECT 1 FROM project_directories d WHERE d.project_id = p.id
    )`).all() as Row[];
    const insert = this.#db.prepare(`INSERT INTO project_directories (id, project_id, name, path, position, is_git_repository, created_at)
      VALUES (@id, @projectId, @name, @path, 0, 0, @createdAt)`);
    for (const project of legacyProjects) {
      insert.run({ id: `legacy-${stringValue(project, "id")}`, projectId: stringValue(project, "id"), name: stringValue(project, "name"), path: stringValue(project, "path"), createdAt: stringValue(project, "created_at") });
    }
  }

  #migrateLegacyTaskDirectoryScopes(): void {
    this.#db.exec(`INSERT INTO task_directory_scopes (task_id, directory_id, position)
      SELECT tasks.id, tasks.target_directory_id, 0 FROM tasks
      WHERE tasks.target_directory_id IS NOT NULL
        AND NOT EXISTS (SELECT 1 FROM task_directory_scopes scope WHERE scope.task_id = tasks.id)`);
  }

  createArea(area: StoredProjectArea): void {
    this.#db.prepare("INSERT INTO project_areas (id, project_id, directory_id, name, path, root_identity) VALUES (@id, @projectId, @directoryId, @name, @path, @rootIdentity)").run(area);
  }
  listAreas(projectId: string): StoredProjectArea[] {
    return this.#db.prepare("SELECT id, project_id AS projectId, directory_id AS directoryId, name, path, root_identity AS rootIdentity, archived_at AS archivedAt FROM project_areas WHERE project_id = ? ORDER BY name, id").all(projectId) as StoredProjectArea[];
  }
  getArea(id: string): StoredProjectArea | null {
    return this.#db.prepare("SELECT id, project_id AS projectId, directory_id AS directoryId, name, path, root_identity AS rootIdentity, archived_at AS archivedAt FROM project_areas WHERE id = ?").get(id) as StoredProjectArea | undefined ?? null;
  }
  relinkArea(id: string, target: Pick<StoredProjectArea, "directoryId" | "path" | "rootIdentity">): void {
    this.#db.prepare("UPDATE project_areas SET directory_id = @directoryId, path = @path, root_identity = @rootIdentity, archived_at = NULL WHERE id = @id").run({ ...target, id });
  }
  archiveArea(id: string, at: string): void {
    this.#db.prepare("UPDATE project_areas SET archived_at = ? WHERE id = ? AND archived_at IS NULL").run(at, id);
  }
  createConversation(conversation: Conversation): void {
    this.#db.prepare("INSERT INTO conversations (id, title, project_id, space, area_id, created_at, updated_at) VALUES (@id, @title, @projectId, @space, @areaId, @createdAt, @updatedAt)").run({ ...conversation, areaId: conversation.areaId ?? null });
  }
  getConversationSpaceSettings(space: ConversationSpace): ConversationSpaceSettings | null {
    return this.#db.prepare("SELECT space, model, default_mode AS defaultMode FROM conversation_space_settings WHERE space = ?").get(space) as ConversationSpaceSettings | undefined ?? null;
  }
  saveConversationSpaceSettings(settings: ConversationSpaceSettings, at: string): void {
    this.#db.prepare(`INSERT INTO conversation_space_settings (space, model, default_mode, updated_at) VALUES (@space, @model, @defaultMode, @at)
      ON CONFLICT(space) DO UPDATE SET model = excluded.model, default_mode = excluded.default_mode, updated_at = excluded.updated_at`).run({ ...settings, at });
  }
  getConversation(id: string): Conversation | null { return mapConversation(this.#db.prepare("SELECT * FROM conversations WHERE id = ?").get(id)); }
  listConversations(): Conversation[] {
    return this.#db.prepare("SELECT * FROM conversations ORDER BY updated_at DESC").all().map(mapConversation).filter(isPresent);
  }
  updateConversation(conversation: Conversation): void {
    this.#db.prepare("UPDATE conversations SET title = @title, project_id = CASE WHEN area_id IS NULL THEN @projectId ELSE project_id END, updated_at = @updatedAt WHERE id = @id").run(conversation);
  }
  deleteConversation(id: string): void {
    const imageIds = this.#db.transaction(() => {
      const images = this.#db.prepare("SELECT id FROM conversation_images WHERE conversation_id = ?").all(id) as { id: string }[];
      this.#db.prepare("DELETE FROM conversation_events WHERE conversation_id = ?").run(id);
      this.#db.prepare("DELETE FROM conversation_images WHERE conversation_id = ?").run(id);
      this.#db.prepare("DELETE FROM conversation_messages WHERE conversation_id = ?").run(id);
      this.#db.prepare("DELETE FROM conversations WHERE id = ?").run(id);
      return images;
    }).immediate();
    for (const image of imageIds) {
      try { removePrivateImage(this.#conversationImageDirectory(), image.id); } catch { /* orphan cleanup on startup retries */ }
    }
  }
  saveConversationMessage(message: ConversationMessage): void {
    this.#db.transaction(() => {
      const previous = this.#db.prepare("SELECT status FROM conversation_messages WHERE id = ?").get(message.id) as { status: string } | undefined;
      this.#writeConversationMessage(message);
      // Partial text changes nothing, and a later click on an answer that already ended is not a call.
      if (!previous || (previous.status === "streaming" && message.status !== "streaming")) this.#recordMessage(message);
    }).immediate();
  }
  #writeConversationMessage(message: ConversationMessage): void {
    this.#db.prepare(`INSERT INTO conversation_messages (id, conversation_id, role, mode, kind, content, proposals_json, status, error, created_at, updated_at, context_json, model, provider, usage_json)
      VALUES (@id, @conversationId, @role, @mode, @kind, @content, @proposalsJson, @status, @error, @createdAt, @updatedAt, @contextJson, @model, @provider, @usageJson)
      ON CONFLICT(id) DO UPDATE SET kind = excluded.kind, content = excluded.content, proposals_json = excluded.proposals_json,
        status = excluded.status, error = excluded.error, updated_at = excluded.updated_at, context_json = excluded.context_json,
        model = excluded.model, provider = excluded.provider, usage_json = excluded.usage_json`)
      .run({ id: message.id, conversationId: message.conversationId, role: message.role, mode: message.mode, kind: message.kind, content: message.content,
        model: message.model ?? null, provider: message.provider ?? null, usageJson: message.usage ? JSON.stringify(message.usage) : null,
        proposalsJson: JSON.stringify(message.proposals), contextJson: JSON.stringify({ attachments: message.attachments, references: message.references, contextRequiresReview: message.contextRequiresReview, briefSourceTaskIds: message.briefSourceTaskIds }), status: message.status, error: message.error, createdAt: message.createdAt, updatedAt: message.updatedAt });
  }
  saveConversationMessageWithImages(message: ConversationMessage, images: ConversationImage[]): void {
    const insert = this.#db.prepare("INSERT INTO conversation_images (id, conversation_id, name, mime_type, size_bytes, sha256) VALUES (?, ?, ?, ?, ?, ?)");
    const dir = this.#conversationImageDirectory();
    const created: string[] = [];
    try {
      this.#db.transaction(() => {
        for (const image of images) {
          const stored = writePrivateImage(dir, image.bytes, image.id);
          created.push(stored.id);
          insert.run(stored.id, message.conversationId, image.name, image.mimeType, stored.size, stored.sha256);
        }
        this.saveConversationMessage(message);
      }).immediate();
    } catch (error) {
      for (const id of created) {
        try { removePrivateImage(dir, id); } catch { /* orphan cleanup on startup retries */ }
      }
      throw error;
    }
  }
  getConversationImage(conversationId: string, attachmentId: string): ConversationImage | null {
    const row = this.#db.prepare("SELECT id, name, mime_type, size_bytes AS size, sha256 FROM conversation_images WHERE conversation_id = ? AND id = ?").get(conversationId, attachmentId) as { id: string; name: string; mime_type: ImageMime; size: number; sha256: string } | undefined;
    if (!row) return null;
    try {
      const bytes = readPrivateImage(this.#conversationImageDirectory(), row);
      return { id: row.id, name: row.name, mimeType: row.mime_type, size: row.size, bytes };
    } catch { return null; }
  }
  #conversationImageDirectory(): string { return resolve(dirname(this.#db.name), `${basename(this.#db.name)}.chat-images`); }
  getConversationMessage(id: string): ConversationMessage | null {
    return mapConversationMessage(this.#db.prepare("SELECT * FROM conversation_messages WHERE id = ?").get(id));
  }
  listConversationMessages(conversationId: string): ConversationMessage[] {
    return this.#db.prepare("SELECT * FROM conversation_messages WHERE conversation_id = ? ORDER BY created_at, rowid").all(conversationId).map(mapConversationMessage).filter(isPresent);
  }
  appendConversationEvent(conversationId: string, kind: ConversationEventKind, payload: Record<string, unknown>, createdAt: string): ConversationEvent {
    return this.#db.transaction(() => {
      const row = this.#db.prepare("SELECT COALESCE(MAX(sequence), 0) AS last FROM conversation_events WHERE conversation_id = ?").get(conversationId) as { last: number };
      const sequence = row.last + 1;
      this.#db.prepare("INSERT INTO conversation_events (conversation_id, sequence, kind, payload_json, created_at) VALUES (?, ?, ?, ?, ?)")
        .run(conversationId, sequence, kind, JSON.stringify(payload), createdAt);
      return { conversationId, sequence, id: `${conversationId}:${sequence}`, kind, payload, createdAt };
    })();
  }
  listConversationEvents(conversationId: string, afterSequence = 0, limit = -1): ConversationEvent[] {
    return this.#db.prepare("SELECT * FROM conversation_events WHERE conversation_id = ? AND sequence > ? ORDER BY sequence LIMIT ?").all(conversationId, afterSequence, limit).map((row) => {
      const item = row as Row;
      const id = stringValue(item, "conversation_id"); const sequence = Number(item.sequence);
      return { conversationId: id, sequence, id: `${id}:${sequence}`, kind: stringValue(item, "kind") as ConversationEventKind,
        payload: JSON.parse(stringValue(item, "payload_json")) as Record<string, unknown>, createdAt: stringValue(item, "created_at") };
    });
  }
  lastConversationEventSequence(conversationId: string): number {
    return (this.#db.prepare("SELECT COALESCE(MAX(sequence), 0) AS last FROM conversation_events WHERE conversation_id = ?").get(conversationId) as { last: number }).last;
  }
  failStreamingConversationMessages(reason: string, at: string): number {
    return this.#db.transaction(() => {
      const open = this.#db.prepare("SELECT * FROM conversation_messages WHERE status = 'streaming'").all().map(mapConversationMessage).filter(isPresent);
      const { changes } = this.#db.prepare("UPDATE conversation_messages SET status = 'failed', error = ?, updated_at = ? WHERE status = 'streaming'").run(reason, at);
      for (const message of open) this.#recordMessage({ ...message, status: "failed", updatedAt: at }, true);
      return changes;
    }).immediate();
  }

  createCoordination(item: Coordination): boolean {
    return this.#db.transaction(() => {
      const created = this.#db.prepare(`INSERT INTO coordinations (id, conversation_id, revision, status, data_json, created_at)
        VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT(id) DO NOTHING`)
        .run(item.id, item.conversationId, item.revision, item.status, JSON.stringify(item), item.createdAt).changes === 1;
      if (created) this.#recordPlanning(item);
      return created;
    }).immediate();
  }
  getCoordination(id: string): Coordination | null {
    return this.#documents<Coordination>("SELECT data_json FROM coordinations WHERE id = ?", id)[0] ?? null;
  }
  listCoordinations(conversationId: string): Coordination[] {
    return this.#documents("SELECT data_json FROM coordinations WHERE conversation_id = ? ORDER BY created_at, rowid", conversationId);
  }
  listActiveCoordinations(): Coordination[] {
    return this.#documents("SELECT data_json FROM coordinations WHERE status IN ('planning', 'running') ORDER BY created_at, rowid");
  }
  updateCoordination(item: Coordination, expected: { revision: number; status: CoordinationStatus }): boolean {
    return this.#db.transaction(() => {
      const updated = this.#db.prepare("UPDATE coordinations SET revision = ?, status = ?, data_json = ? WHERE id = ? AND revision = ? AND status = ?")
        .run(item.revision, item.status, JSON.stringify(item), item.id, expected.revision, expected.status).changes === 1;
      // Only the end of a planning in progress: editing or running an older plan does not import its history.
      if (updated && expected.status === "planning") this.#recordPlanning(item);
      return updated;
    }).immediate();
  }
  startCoordinationRun(item: Coordination, run: CoordinationRun): boolean {
    return this.#db.transaction(() => {
      if (!this.updateCoordination(item, { revision: run.revision, status: "draft" })) return false;
      this.#db.prepare("INSERT INTO coordination_runs (id, coordination_id, revision, data_json) VALUES (?, ?, ?, ?)")
        .run(run.id, run.coordinationId, run.revision, JSON.stringify(run));
      this.#recordRun(item.conversationId, run);
      return true;
    }).immediate();
  }
  saveCoordinationRun(run: CoordinationRun): void {
    this.#db.transaction(() => {
      const previous = this.#db.prepare(`SELECT json_extract(r.data_json, '$.status') AS status, c.conversation_id
        FROM coordination_runs r JOIN coordinations c ON c.id = r.coordination_id WHERE r.id = ?`).get(run.id) as { status: string; conversation_id: string } | undefined;
      if (!previous) return;
      this.#db.prepare("UPDATE coordination_runs SET data_json = ? WHERE id = ?").run(JSON.stringify(run), run.id);
      // A decision about a run that already ended is not a call.
      if (previous.status === "running" || previous.status === "consolidating") this.#recordRun(previous.conversation_id, run);
    }).immediate();
  }
  #recordRun(conversationId: string, run: CoordinationRun): void {
    this.consumption.record(coordinationRunConsumption({ coordinationId: run.coordinationId, conversationId, ...this.#conversationScope(conversationId), run }));
  }
  listCoordinationRuns(coordinationId: string): CoordinationRun[] {
    return this.#documents("SELECT data_json FROM coordination_runs WHERE coordination_id = ? ORDER BY revision DESC", coordinationId);
  }
  listAreaCoordinationRuns(areaId: string): Array<{ conversationId: string; run: CoordinationRun }> {
    const rows = this.#db.prepare(`SELECT r.data_json, c.conversation_id FROM coordination_runs r JOIN coordinations c ON c.id = r.coordination_id
      WHERE EXISTS (SELECT 1 FROM json_each(r.data_json, '$.grants') g WHERE json_extract(g.value, '$.areaId') = ?)
      ORDER BY r.rowid DESC LIMIT 20`).all(areaId) as Array<{ data_json: string; conversation_id: string }>;
    return rows.map((row) => ({ conversationId: row.conversation_id, run: JSON.parse(row.data_json) as CoordinationRun }));
  }
  listCoordinationIndex(query: Parameters<CoordinationStore["listCoordinationIndex"]>[0]): CoordinationIndexRow[] {
    // SQLite drops the large fields, so a polled index never loads answers or diffs.
    const omitted = jsonPaths(["$.report", ...largeRunFields]);
    const rows = this.#db.prepare(`SELECT c.data_json, v.project_id, v.area_id, json_remove(r.data_json, ${omitted}) AS run_json,
        (SELECT COUNT(*) FROM coordination_runs a WHERE a.coordination_id = c.id) AS runs
      FROM coordinations c JOIN conversations v ON v.id = c.conversation_id
      LEFT JOIN coordination_runs r ON r.coordination_id = c.id
        AND r.revision = (SELECT MAX(l.revision) FROM coordination_runs l WHERE l.coordination_id = c.id)
      WHERE c.status ${query.state === "history" ? "=" : "<>"} 'finished'
        AND (@projectId IS NULL OR v.project_id = @projectId)
        AND (@areaId IS NULL OR v.area_id = @areaId
          OR EXISTS (SELECT 1 FROM json_each(c.data_json, '$.plan.subtasks') s WHERE json_extract(s.value, '$.write.areaId') = @areaId)
          OR EXISTS (SELECT 1 FROM json_each(r.data_json, '$.grants') g WHERE json_extract(g.value, '$.areaId') = @areaId))
      ORDER BY c.status = 'draft', json_extract(c.data_json, '$.updatedAt') DESC, c.rowid DESC LIMIT @limit`)
      .all({ projectId: query.projectId, areaId: query.areaId, limit: query.limit }) as
      Array<{ data_json: string; project_id: string | null; area_id: string | null; run_json: string | null; runs: number }>;
    return rows.map((row) => ({ coordination: JSON.parse(row.data_json) as Coordination, projectId: row.project_id, areaId: row.area_id,
      run: row.run_json === null ? null : JSON.parse(row.run_json) as IndexedCoordinationRun, runs: row.runs }));
  }

  readUnifiedUsage(scope: UsageScope): UnifiedUsage | null {
    return this.consumption.settings().stage === "legacy" ? null : readUnifiedUsage(this.#db, this.consumption, scope);
  }
  /** The same source of the usage history: the registry once activated, or the original records, never both. */
  readConsumptionFacts(range: Parameters<ConsumptionCenterStore["readConsumptionFacts"]>[0]): ReturnType<ConsumptionCenterStore["readConsumptionFacts"]> {
    return this.consumption.settings().stage === "legacy" ? { reading: "legacy", facts: legacyFacts(this.#db, range) } : { reading: "unified", facts: unifiedFacts(this.#db, range) };
  }
  consumptionNames(dimension: Parameters<ConsumptionCenterStore["consumptionNames"]>[0], ids: readonly string[]): Map<string, string> {
    return consumptionNames(this.#db, dimension, ids);
  }
  listUsageExecutions(scope: UsageScope): UsageExecutionRow[] {
    const rows = this.#db.prepare(`${usageExecutionSql}
      WHERE (@projectId IS NULL OR t.project_id = @projectId) AND (@areaId IS NULL OR t.area_id = @areaId)
        AND (@since IS NULL OR COALESCE(e.started_at, e.finished_at, t.updated_at) >= @since)`).all({ ...scope }) as Row[];
    return rows.map(mapUsageExecution);
  }
  listUsagePlannings({ since, projectId }: Omit<UsageScope, "areaId">): UsagePlanningRow[] {
    return listUsagePlannings(this.#db, { since, projectId });
  }
  listUsageRuns({ since, projectId }: Omit<UsageScope, "areaId">): UsageRunRow[] {
    return listUsageRuns(this.#db, { since, projectId });
  }

  getRoutingSettings(projectId: string | null, kind: TaskKind | null = null): RoutingSettings | null {
    if (kind !== null && !this.#hasRoutingPurposes()) return null;
    const row = (kind === null ? this.#db.prepare("SELECT settings_json FROM routing_settings WHERE scope = ?").get(projectId ?? "")
      : this.#db.prepare("SELECT settings_json FROM routing_purpose_settings WHERE scope = ? AND kind = ?").get(projectId ?? "", kind)) as { settings_json: string } | undefined;
    return row ? JSON.parse(row.settings_json) as RoutingSettings : null;
  }
  #hasRoutingPurposes(): boolean {
    return this.#db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'routing_purpose_settings'").get() !== undefined;
  }
  /**
   * The table of the purposes is only created by the first choice, like the prices: no new schema version, and a
   * database that never used it stays as it was.
   */
  #saveRoutingPurpose(projectId: string | null, kind: TaskKind, settings: RoutingSettings | null): void {
    if (settings === null) {
      if (this.#hasRoutingPurposes()) this.#db.prepare("DELETE FROM routing_purpose_settings WHERE scope = ? AND kind = ?").run(projectId ?? "", kind);
      return;
    }
    this.#db.transaction(() => {
      this.#db.exec(`CREATE TABLE IF NOT EXISTS routing_purpose_settings (scope TEXT NOT NULL, project_id TEXT REFERENCES projects(id) ON DELETE CASCADE,
        kind TEXT NOT NULL, settings_json TEXT NOT NULL, PRIMARY KEY (scope, kind), CHECK (scope = COALESCE(project_id, '')))`);
      this.#db.prepare(`INSERT INTO routing_purpose_settings (scope, project_id, kind, settings_json) VALUES (?, ?, ?, ?)
        ON CONFLICT(scope, kind) DO UPDATE SET settings_json = excluded.settings_json`).run(projectId ?? "", projectId, kind, JSON.stringify(settings));
    }).immediate();
  }
  saveRoutingSettings(projectId: string | null, settings: RoutingSettings | null, kind: TaskKind | null = null): void {
    if (kind !== null) { this.#saveRoutingPurpose(projectId, kind, settings); return; }
    if (settings === null) {
      this.#db.prepare("DELETE FROM routing_settings WHERE scope = ?").run(projectId ?? "");
      return;
    }
    this.#db.prepare(`INSERT INTO routing_settings (scope, project_id, settings_json) VALUES (?, ?, ?)
      ON CONFLICT(scope) DO UPDATE SET settings_json = excluded.settings_json`).run(projectId ?? "", projectId, JSON.stringify(settings));
  }
  listRoutingEvidence({ projectId, areaId, kind, since }: Parameters<RoutingStore["listRoutingEvidence"]>[0]): RoutingEvidence[] {
    // Coordinated writes follow a plan and a model the operator approved, so they are another kind of work.
    const rows = this.#db.prepare(`SELECT e.id, e.provider, e.model, e.status, e.started_at, e.finished_at, e.usage_json, f.rating,
        (EXISTS (SELECT 1 FROM execution_permissions p WHERE p.execution_id = e.id)
          -- The time also has what the replaced provider took to refuse.
          OR EXISTS (SELECT 1 FROM execution_events f WHERE f.execution_id = e.id AND f.kind = 'provider_fallback')) AS asked,
        EXISTS (SELECT 1 FROM executions n WHERE n.task_id = e.task_id AND n.started_at > e.started_at) AS repeated,
        c.total_tokens, c.input_tokens, c.output_tokens, c.thinking_tokens, c.cache_read_tokens, c.cache_write_tokens
      FROM executions e JOIN tasks t ON t.id = e.task_id LEFT JOIN execution_feedback f ON f.execution_id = e.id
        LEFT JOIN consumption_records c ON c.id = 'execution:' || e.id
      WHERE t.project_id = @projectId AND t.area_id IS @areaId AND t.kind = @kind AND t.coordination_run_id IS NULL
        AND e.status IN ('completed', 'failed') AND e.started_at >= @since AND e.finished_at IS NOT NULL
        AND e.provider IS NOT NULL AND e.model IS NOT NULL
        AND NOT EXISTS (SELECT 1 FROM execution_events v WHERE v.execution_id = e.id AND v.kind = 'interrupted')
      ORDER BY e.started_at DESC, e.id`).all({ projectId, areaId, kind, since }) as Row[];
    // Same source as the history and the costs of the consumption center in each stage.
    const unified = this.consumption.settings().stage !== "legacy";
    const costOf = costReader(rows.length ? listPrices(this.#db) : []);
    return rows.map((row) => {
      const [provider, model, at] = [stringValue(row, "provider"), stringValue(row, "model"), stringValue(row, "started_at")];
      const elapsed = Date.parse(stringValue(row, "finished_at")) - Date.parse(at);
      const recorded = consumptionTokens({ total: row.total_tokens, input: row.input_tokens, output: row.output_tokens, thinking: row.thinking_tokens,
        cacheRead: row.cache_read_tokens, cacheWrite: row.cache_write_tokens });
      const tokens = unified && hasTokens(recorded) ? recorded : consumptionTokens(parseUsage(nullableString(row, "usage_json")));
      const cost = costOf({ provider, model, channel: "agent", at, tokens, coverage: hasTokens(tokens) ? "reported" : "unavailable" });
      return { executionId: stringValue(row, "id"), provider, model,
        status: stringValue(row, "status") as RoutingEvidence["status"], durationMs: row.asked === 1 || !(elapsed >= 0) ? null : elapsed,
        tokens: tokens.total, rating: nullableString(row, "rating") as RoutingEvidence["rating"], repeated: row.repeated === 1,
        // A partial cost is only a minimum, so comparing it would favour whoever reports less.
        cost: cost && "version" in cost && !cost.partial ? { amount: cost.amount, currency: cost.version.currency, billing: cost.version.billing } : null };
    });
  }
  tokensFinishedSince(since: string): Map<string, number> {
    const rows = this.#db.prepare(this.consumption.settings().stage === "budget" ? `SELECT provider, SUM(total_tokens) AS total FROM consumption_records
      WHERE COALESCE(finished_at, at) >= ? AND provider IS NOT NULL AND total_tokens IS NOT NULL GROUP BY provider` : `SELECT provider, SUM(json_extract(usage_json, '$.total')) AS total FROM executions
      WHERE finished_at >= ? AND provider IS NOT NULL AND json_valid(usage_json) GROUP BY provider`).all(since) as Row[];
    return new Map(rows.map((row) => [stringValue(row, "provider"), Number(row.total ?? 0)]));
  }
  listRoutingDecisions({ projectId, areaId, kind, limit }: RoutingDecisionFilter): RoutingDecision[] {
    const rows = this.#db.prepare(`SELECT d.id, d.task_id, d.created_at, d.routing_json, t.title, t.project_id, t.area_id, e.status, f.rating, f.updated_at
      FROM delegation_decisions d JOIN tasks t ON t.id = d.task_id
      LEFT JOIN executions e ON e.id = json_extract(d.routing_json, '$.executionId') LEFT JOIN execution_feedback f ON f.execution_id = e.id
      WHERE d.routing_json IS NOT NULL AND (@projectId IS NULL OR t.project_id = @projectId) AND (@areaId IS NULL OR t.area_id = @areaId)
        AND (@kind IS NULL OR json_extract(d.routing_json, '$.kind') = @kind)
      ORDER BY d.created_at DESC, d.rowid DESC LIMIT @limit`).all({ projectId: projectId ?? null, areaId: areaId ?? null, kind: kind ?? null, limit }) as Row[];
    return rows.map((row) => {
      const { executionId, ...record } = JSON.parse(stringValue(row, "routing_json")) as NonNullable<DelegationDecision["routing"]>;
      return { id: stringValue(row, "id"), executionId, taskId: stringValue(row, "task_id"), taskTitle: stringValue(row, "title"), projectId: stringValue(row, "project_id"),
        areaId: nullableString(row, "area_id"), createdAt: stringValue(row, "created_at"), executionStatus: nullableString(row, "status") as RoutingDecision["executionStatus"],
        feedback: mapFeedback(row), record };
    });
  }
  getExecutionFeedback(executionId: string): ExecutionFeedback | null {
    const row = this.#db.prepare("SELECT rating, updated_at FROM execution_feedback WHERE execution_id = ?").get(executionId) as Row | undefined;
    return row ? mapFeedback(row) : null;
  }
  saveExecutionFeedback(executionId: string, feedback: ExecutionFeedback | null): void {
    if (feedback === null) {
      this.#db.prepare("DELETE FROM execution_feedback WHERE execution_id = ?").run(executionId);
      return;
    }
    this.#db.prepare(`INSERT INTO execution_feedback (execution_id, rating, updated_at) VALUES (?, ?, ?)
      ON CONFLICT(execution_id) DO UPDATE SET rating = excluded.rating, updated_at = excluded.updated_at`).run(executionId, feedback.rating, feedback.updatedAt);
  }

  listProjectMemories(projectId: string): ProjectMemory[] {
    return this.#documents(`SELECT data_json FROM project_memories WHERE project_id = ?
      ORDER BY CASE status WHEN 'pending' THEN 0 WHEN 'approved' THEN 1 ELSE 2 END, rowid DESC`, projectId);
  }
  getProjectMemory(id: string): ProjectMemory | null {
    return this.#documents<ProjectMemory>("SELECT data_json FROM project_memories WHERE id = ?", id)[0] ?? null;
  }
  listProjectMemoryVersions(id: string): ProjectMemory[] {
    return this.#documents("SELECT data_json FROM project_memory_versions WHERE memory_id = ? ORDER BY version DESC", id);
  }
  createProjectMemories(items: readonly ProjectMemory[]): number {
    // Unique by current text and by the text first suggested, so neither a discarded nor an edited suggestion comes back.
    const insert = this.#db.prepare(`INSERT INTO project_memories (id, project_id, area_id, fingerprint, origin, status, version, data_json)
      VALUES (@id, @projectId, @areaId, @fingerprint, COALESCE(@areaId, '') || ':' || @fingerprint, @status, @version, @data) ON CONFLICT DO NOTHING`);
    return this.#db.transaction(() => {
      let created = 0;
      for (const item of items) {
        if (insert.run(memoryRow(item)).changes !== 1) continue;
        this.#saveMemoryVersion(item);
        created += 1;
      }
      return created;
    }).immediate();
  }
  updateProjectMemory(item: ProjectMemory, expectedVersion: number): "saved" | "stale" | "duplicate" {
    return this.#db.transaction((): "saved" | "stale" | "duplicate" => {
      const row = memoryRow(item);
      if (this.#db.prepare(`SELECT 1 FROM project_memories WHERE project_id = @projectId AND COALESCE(area_id, '') = COALESCE(@areaId, '')
        AND fingerprint = @fingerprint AND id <> @id`).get({ projectId: row.projectId, areaId: row.areaId, fingerprint: row.fingerprint, id: row.id })) return "duplicate";
      const { projectId: _project, ...values } = row;
      if (this.#db.prepare(`UPDATE project_memories SET area_id = @areaId, fingerprint = @fingerprint, status = @status, version = @version, data_json = @data
        WHERE id = @id AND version = @expectedVersion`).run({ ...values, expectedVersion }).changes !== 1) return "stale";
      this.#saveMemoryVersion(item);
      return "saved";
    }).immediate();
  }
  memorySourceExists(source: MemorySource): boolean {
    return Boolean(this.#db.prepare("SELECT 1 FROM coordination_runs WHERE id = ? AND coordination_id = ?").get(source.runId, source.coordinationId));
  }
  #saveMemoryVersion(item: ProjectMemory): void {
    this.#db.prepare("INSERT INTO project_memory_versions (memory_id, version, data_json) VALUES (?, ?, ?)").run(item.id, item.version, JSON.stringify(item));
  }

  #documents<T>(sql: string, ...values: string[]): T[] {
    return (this.#db.prepare(sql).all(...values) as Array<{ data_json: string }>).map((row) => JSON.parse(row.data_json) as T);
  }

  #addColumnIfMissing(table: "projects" | "project_areas" | "tasks" | "executions" | "task_transitions" | "provider_settings" | "conversations" | "conversation_messages" | "delegation_decisions", column: string, definition: string): boolean {
    const columns = this.#db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>;
    if (columns.some((item) => item.name === column)) return false;
    this.#db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
    return true;
  }
}

interface ResolvedFolder { id: string; path: string; canonical: string }
/** Everything of an execution except `output`, which can be megabytes and only the detail shows. */
const executionSummaryColumns = `e.id, e.task_id, e.lease_id, e.provider, e.status, e.started_at, e.finished_at, e.summary, e.prompt,
  e.usage_json, e.transport, e.model, e.session_id`;
const memoryRow = (item: ProjectMemory) => ({ id: item.id, projectId: item.projectId, areaId: item.areaId, fingerprint: memoryFingerprint(item.text),
  status: item.status, version: item.version, data: JSON.stringify(item) });
