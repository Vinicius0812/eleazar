import type Database from "better-sqlite3";

import type { Automation, AutomationRun, AutomationRunPatch, AutomationState, AutomationStore } from "../core/automations.js";
import { nullableString, parseUsage, stringValue, type Row } from "./control-room-rows.js";

/** Automations and their history, over the connection of the Control Room store. */
export class SqliteAutomationStore implements AutomationStore {
  readonly #db: Database.Database;
  /** `onRun` joins the transaction that changed a run in progress. */
  constructor(db: Database.Database, private readonly onRun?: (run: AutomationRun, projectId: string | null) => void) { this.#db = db; }

  create(automation: Automation): void {
    this.#db.prepare(`INSERT INTO automations (id, project_id, directory_id, name, description, prompt, provider, model, lean, schedule_json, limits_json,
        status, status_reason, next_run_at, consecutive_failures, revision, created_at, updated_at)
      VALUES (@id, @projectId, @directoryId, @name, @description, @prompt, @provider, @model, @lean, @scheduleJson, @limitsJson,
        @status, @statusReason, @nextRunAt, @consecutiveFailures, @revision, @createdAt, @updatedAt)`).run(automationValues(automation));
  }
  get(id: string): Automation | null {
    const row = this.#db.prepare("SELECT * FROM automations WHERE id = ?").get(id) as Row | undefined;
    return row ? mapAutomation(row) : null;
  }
  list(projectId?: string): Automation[] {
    const rows = projectId === undefined ? this.#db.prepare("SELECT * FROM automations ORDER BY name COLLATE NOCASE, id").all()
      : this.#db.prepare("SELECT * FROM automations WHERE project_id = ? ORDER BY name COLLATE NOCASE, id").all(projectId);
    return (rows as Row[]).map(mapAutomation);
  }
  save(automation: Automation, expectedRevision: number): boolean {
    return this.#db.prepare(`UPDATE automations SET directory_id = @directoryId, name = @name, description = @description, prompt = @prompt,
        provider = @provider, model = @model, lean = @lean, schedule_json = @scheduleJson, limits_json = @limitsJson, status = @status, status_reason = @statusReason,
        next_run_at = @nextRunAt, consecutive_failures = @consecutiveFailures, revision = @revision, updated_at = @updatedAt
      WHERE id = @id AND revision = @expectedRevision`).run({ ...automationValues(automation), expectedRevision }).changes === 1;
  }
  setState(id: string, state: AutomationState, at: string): void {
    this.#db.prepare(`UPDATE automations SET status = @status, status_reason = @statusReason, next_run_at = @nextRunAt,
      consecutive_failures = @consecutiveFailures, updated_at = @at WHERE id = @id`)
      .run({ id, at, status: state.status, statusReason: state.statusReason, nextRunAt: state.nextRunAt, consecutiveFailures: state.consecutiveFailures });
  }
  claim(id: string, state: AutomationState | null, runs: readonly AutomationRun[], at: string): string[] {
    return this.#db.transaction(() => {
      if (state) this.setState(id, state, at);
      // Only a repeated time is ignored; any other constraint still fails and undoes everything.
      const insert = this.#db.prepare(`INSERT INTO automation_runs (id, automation_id, trigger, scheduled_at, missed_count, status, reason_code, reason,
          task_id, execution_id, provider, model, usage_json, quota_json, created_at, finished_at)
        VALUES (@id, @automationId, @trigger, @scheduledAt, @missedCount, @status, @reasonCode, @reason,
          @taskId, @executionId, @provider, @model, @usageJson, @quotaJson, @createdAt, @finishedAt)
        ON CONFLICT(automation_id, scheduled_at) DO NOTHING`);
      return runs.filter((run) => insert.run(runValues(run)).changes === 1).map((run) => run.id);
    }).immediate();
  }
  updateRun(id: string, patch: AutomationRunPatch): void {
    this.#db.transaction(() => {
      const current = this.getRun(id);
      if (!current) return;
      this.#db.prepare(`UPDATE automation_runs SET status = @status, reason_code = @reasonCode, reason = @reason, task_id = @taskId, execution_id = @executionId,
        provider = @provider, model = @model, usage_json = @usageJson, quota_json = @quotaJson, finished_at = @finishedAt WHERE id = @id`)
        .run(runValues({ ...current, ...patch }));
      if (current.status === "dispatching" || current.status === "running") this.onRun?.({ ...current, ...patch }, this.get(current.automationId)?.projectId ?? null);
    }).immediate();
  }
  /** The run that started this execution. Before the run names it, the run in progress of the same task. */
  runOfExecution(taskId: string, executionId: string): { id: string; automationId: string } | null {
    return this.#db.prepare(`SELECT id, automation_id AS automationId FROM automation_runs WHERE task_id = @taskId
      AND (execution_id = @executionId OR (execution_id IS NULL AND status IN ('dispatching', 'running'))) LIMIT 1`)
      .get({ taskId, executionId }) as { id: string; automationId: string } | undefined ?? null;
  }
  getRun(id: string): AutomationRun | null {
    const row = this.#db.prepare("SELECT * FROM automation_runs WHERE id = ?").get(id) as Row | undefined;
    return row ? mapRun(row) : null;
  }
  listRuns(automationId: string, limit: number, before?: string): AutomationRun[] {
    const rows = this.#db.prepare(`SELECT * FROM automation_runs WHERE automation_id = @automationId
      AND (@before IS NULL OR rowid < (SELECT rowid FROM automation_runs WHERE id = @before AND automation_id = @automationId))
      ORDER BY rowid DESC LIMIT @limit`).all({ automationId, limit, before: before ?? null });
    return (rows as Row[]).map(mapRun);
  }
  listOpenRuns(automationId?: string): AutomationRun[] {
    return (this.#db.prepare(`SELECT * FROM automation_runs WHERE status IN ('dispatching', 'running')
      AND (@automationId IS NULL OR automation_id = @automationId) ORDER BY rowid`).all({ automationId: automationId ?? null }) as Row[]).map(mapRun);
  }
  /** Every run that started an execution, without the texts and the quota it recorded. */
  listExecutedRuns(): Array<{ run: AutomationRun; projectId: string | null }> {
    const rows = this.#db.prepare(`SELECT r.id, r.automation_id, r.trigger, r.scheduled_at, r.missed_count, r.status, r.reason_code, NULL AS reason, r.task_id, r.execution_id,
        r.provider, r.model, r.usage_json, NULL AS quota_json, r.created_at, r.finished_at, a.project_id
      FROM automation_runs r LEFT JOIN automations a ON a.id = r.automation_id WHERE r.execution_id IS NOT NULL ORDER BY r.rowid`).all() as Row[];
    return rows.map((row) => ({ run: mapRun(row), projectId: nullableString(row, "project_id") }));
  }
  countRuns(automationId: string, since: string): number {
    return (this.#db.prepare(`SELECT COUNT(*) AS total FROM automation_runs WHERE automation_id = ? AND created_at >= ?
      AND status NOT IN ('skipped', 'missed')`).get(automationId, since) as { total: number }).total;
  }
  ownsTask(taskId: string): boolean {
    return Boolean(this.#db.prepare("SELECT 1 FROM automation_runs WHERE task_id = ? LIMIT 1").get(taskId));
  }
}

function automationValues({ schedule, limits, lean, ...values }: Automation) {
  return { ...values, lean: lean ? 1 : 0, scheduleJson: JSON.stringify(schedule), limitsJson: JSON.stringify(limits) };
}
function runValues({ usage, quota, ...values }: AutomationRun) {
  return { ...values, usageJson: usage ? JSON.stringify(usage) : null, quotaJson: quota ? JSON.stringify(quota) : null };
}
function mapAutomation(row: Row): Automation {
  return { id: stringValue(row, "id"), projectId: stringValue(row, "project_id"), directoryId: stringValue(row, "directory_id"), name: stringValue(row, "name"),
    description: stringValue(row, "description"), prompt: stringValue(row, "prompt"), provider: stringValue(row, "provider"), model: nullableString(row, "model"), lean: row.lean === 1,
    schedule: JSON.parse(stringValue(row, "schedule_json")) as Automation["schedule"], limits: JSON.parse(stringValue(row, "limits_json")) as Automation["limits"],
    status: stringValue(row, "status") as Automation["status"], statusReason: nullableString(row, "status_reason"), nextRunAt: nullableString(row, "next_run_at"),
    consecutiveFailures: Number(row.consecutive_failures), revision: Number(row.revision), createdAt: stringValue(row, "created_at"), updatedAt: stringValue(row, "updated_at") };
}
function mapRun(row: Row): AutomationRun {
  const quota = nullableString(row, "quota_json");
  return { id: stringValue(row, "id"), automationId: stringValue(row, "automation_id"), trigger: stringValue(row, "trigger") as AutomationRun["trigger"],
    scheduledAt: nullableString(row, "scheduled_at"), missedCount: Number(row.missed_count), status: stringValue(row, "status") as AutomationRun["status"],
    reasonCode: nullableString(row, "reason_code") as AutomationRun["reasonCode"], reason: nullableString(row, "reason"),
    taskId: nullableString(row, "task_id"), executionId: nullableString(row, "execution_id"), provider: nullableString(row, "provider"), model: nullableString(row, "model"),
    usage: parseUsage(nullableString(row, "usage_json")), quota: quota ? JSON.parse(quota) as AutomationRun["quota"] : null,
    createdAt: stringValue(row, "created_at"), finishedAt: nullableString(row, "finished_at") };
}
