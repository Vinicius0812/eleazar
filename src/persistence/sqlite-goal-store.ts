import { isDeepStrictEqual } from "node:util";

import type Database from "better-sqlite3";

import { conflict, statusError } from "../core/errors.js";
import { assertGoalReferences, createGoal, restoreGoal, updateGoalDefinition } from "../core/goal.js";
import { goalLimitReached, isTerminalGoalStatus, transitionGoal } from "../core/goal-state.js";
import type {
  Goal, GoalActor, GoalAuditAction, GoalAuditEvent, GoalChange, GoalDefinition, GoalEvent, GoalFilter, GoalReservation,
  GoalReservationRequest, GoalReservationResult, GoalStatus, GoalStore
} from "../core/goal-types.js";
import { stringValue, type Row } from "./control-room-rows.js";

const selectGoal = `SELECT g.*, v.definition_json FROM goals g
  JOIN goal_versions v ON v.goal_id = g.id AND v.version = g.definition_version`;
/** Moves that lead to work. The others must remain possible after a registration changed. */
const needsReferences: ReadonlySet<GoalStatus> = new Set(["planning", "ready", "running"]);
const textOrNull = (row: Row, key: string) => row[key] === null ? null : stringValue(row, key);

/**
 * Goals over a connection that already has the schema. It never starts anything. Every write is recalculated from the
 * stored record with the rules of the core, so a caller cannot persist a state, an approval or a completion they refuse.
 */
export class SqliteGoalStore implements GoalStore {
  readonly #db: Database.Database;
  constructor(db: Database.Database) { this.#db = db; }

  createGoal(change: GoalChange): void {
    const goal = restoreGoal(change.goal);
    assertSameChange(createGoal(goal.definition, { id: goal.id, now: new Date(goal.createdAt) }), goal, change.event);
    this.#db.transaction(() => {
      if (this.#db.prepare("SELECT 1 FROM goals WHERE id = ?").get(goal.id)) throw conflict("Já existe uma meta com este identificador.");
      this.#assertReferences(goal.definition);
      this.#db.prepare(`INSERT INTO goals (id, project_id, schema_version, revision, definition_version, status, state_json, created_at, updated_at)
        VALUES (@id, @projectId, @schemaVersion, @revision, @definitionVersion, @status, @state, @createdAt, @updatedAt)`)
        .run({ ...columns(goal), projectId: goal.definition.projectId, schemaVersion: goal.schemaVersion, createdAt: goal.createdAt });
      this.#insertVersion(goal);
      this.#insertEvent(change.event, "created", goal.definitionVersion);
    }).immediate();
  }

  getGoal(id: string): Goal | null {
    const row = this.#db.prepare(`${selectGoal} WHERE g.id = ?`).get(id) as Row | undefined;
    return row ? fromRow(row) : null;
  }

  /** Most recently changed first. */
  listGoals(filter: GoalFilter): Goal[] {
    if (!Number.isInteger(filter.limit) || filter.limit < 1 || filter.limit > 500) throw statusError("O limite da lista deve ficar entre 1 e 500.", 400);
    const conditions = [`g.archived_at IS ${filter.archived ? "NOT NULL" : "NULL"}`];
    const values: string[] = [];
    if (filter.projectId !== undefined) { conditions.push("g.project_id = ?"); values.push(filter.projectId); }
    if (filter.statuses) { conditions.push(`g.status IN (${filter.statuses.map(() => "?").join(", ")})`); values.push(...filter.statuses); }
    return (this.#db.prepare(`${selectGoal} WHERE ${conditions.join(" AND ")} ORDER BY g.updated_at DESC, g.id LIMIT ?`)
      .all(...values, filter.limit) as Row[]).map(fromRow);
  }

  replaceGoal(change: GoalChange, expectedRevision: number): boolean {
    const goal = restoreGoal(change.goal);
    const { event } = change;
    return this.#db.transaction(() => {
      const stored = this.getGoal(goal.id);
      if (!stored || stored.revision !== expectedRevision) return false;
      const now = new Date(goal.updatedAt);
      const edited = goal.definitionVersion !== stored.definitionVersion;
      assertSameChange(edited
        ? updateGoalDefinition(stored, goal.definition, expectedRevision, now)
        : transitionGoal(stored, { to: goal.status, actor: event.actor, expectedRevision, reason: event.reason,
          ...(goal.completion ? { checks: goal.completion.checks } : {}) }, now), goal, event);
      if (edited || needsReferences.has(goal.status)) this.#assertReferences(goal.definition);
      if (goal.status === "completed" && this.#commitment(goal.id).open) throw conflict("A meta ainda tem um envio sem resultado registrado.");
      if (edited) this.#insertVersion(goal);
      this.#update(goal, expectedRevision);
      this.#insertEvent(event, edited ? "defined" : "moved", goal.definitionVersion);
      return true;
    }).immediate();
  }

  /** Oldest first. */
  listGoalEvents(goalId: string): GoalAuditEvent[] {
    return (this.#db.prepare("SELECT * FROM goal_events WHERE goal_id = ? ORDER BY revision").all(goalId) as Row[]).map((row) => ({
      goalId: stringValue(row, "goal_id"), revision: Number(row.revision), action: stringValue(row, "action") as GoalAuditAction,
      definitionVersion: Number(row.definition_version), from: textOrNull(row, "from_status") as GoalStatus | null,
      to: stringValue(row, "to_status") as GoalStatus, actor: stringValue(row, "actor") as GoalActor, reason: textOrNull(row, "reason"), at: stringValue(row, "at")
    }));
  }

  listGoalDefinitions(goalId: string): Array<{ version: number; definition: GoalDefinition; createdAt: string }> {
    return (this.#db.prepare("SELECT * FROM goal_versions WHERE goal_id = ? ORDER BY version").all(goalId) as Row[]).map((row) => ({
      version: Number(row.version), definition: parseJson(row, "definition_json") as GoalDefinition, createdAt: stringValue(row, "created_at")
    }));
  }

  archiveGoal(id: string, expectedRevision: number, now: Date): boolean {
    return this.#db.transaction(() => {
      const stored = this.getGoal(id);
      if (!stored || stored.revision !== expectedRevision) return false;
      if (this.#db.prepare("SELECT 1 FROM goals WHERE id = ? AND archived_at IS NOT NULL").get(id)) throw conflict("A meta já está arquivada.");
      if (!isTerminalGoalStatus(stored.status)) throw conflict("Só uma meta encerrada pode ser arquivada. Cancele-a antes.");
      if (this.#commitment(id).open) throw conflict("A meta ainda tem um envio sem resultado registrado.");
      const at = now.toISOString();
      const goal = { ...stored, revision: stored.revision + 1, updatedAt: at };
      this.#update(goal, expectedRevision);
      this.#db.prepare("UPDATE goals SET archived_at = ? WHERE id = ?").run(at, id);
      this.#insertEvent(sameStatusEvent(goal, "operator"), "archived", goal.definitionVersion);
      return true;
    }).immediate();
  }

  reserveGoalTurn(request: GoalReservationRequest, now: Date): GoalReservation {
    const { id, goalId, expectedRevision, estimatedTokens } = request;
    if (!/^[A-Za-z0-9][A-Za-z0-9._:-]{0,119}$/.test(id)) throw statusError("Identificador de reserva inválido.", 400);
    // Without an estimate the token limit could not be guaranteed, so nothing is reserved.
    if (!Number.isInteger(estimatedTokens) || estimatedTokens < 1 || estimatedTokens > 1_000_000_000) throw statusError("Informe a estimativa de tokens do envio.", 400);
    return this.#db.transaction(() => {
      const goal = this.getGoal(goalId);
      if (!goal) throw statusError("Meta não encontrada.", 404);
      if (goal.revision !== expectedRevision) throw conflict("A meta mudou. Recarregue antes de continuar.");
      if (goal.status !== "running") throw conflict("Só uma meta em execução pode reservar um envio.");
      if (this.#db.prepare("SELECT 1 FROM goal_reservations WHERE id = ?").get(id)) throw conflict("Este envio já foi reservado.");
      this.#assertReferences(goal.definition);
      const reached = goalLimitReached(goal, now);
      if (reached) throw conflict(`Limite da meta atingido: ${reached}.`);
      const { limits } = goal.definition;
      const { open, tokens } = this.#commitment(goalId);
      if (goal.usage.attempts + open >= limits.maxAttempts) throw conflict("Limite da meta atingido: attempts.");
      if (goal.usage.tokens + tokens + estimatedTokens > limits.maxTokens) throw conflict("Limite da meta atingido: tokens.");
      const reservation: GoalReservation = { id, goalId, definitionVersion: goal.definitionVersion, estimatedTokens, state: "open",
        reportedTokens: null, createdAt: now.toISOString(), closedAt: null };
      this.#db.prepare(`INSERT INTO goal_reservations (id, goal_id, definition_version, estimated_tokens, state, reported_tokens, created_at, closed_at)
        VALUES (@id, @goalId, @definitionVersion, @estimatedTokens, @state, @reportedTokens, @createdAt, @closedAt)`).run(reservation);
      return reservation;
    }).immediate();
  }

  /** Accepted in any state of the goal: what was consumed counts even after a pause or a cancellation. */
  closeGoalReservation(id: string, result: GoalReservationResult, now: Date): Goal | null {
    const tokens = result.sent ? result.tokens : null;
    if (tokens !== null && (!Number.isInteger(tokens) || tokens < 0 || tokens > 1_000_000_000_000)) throw statusError("Consumo inválido.", 400);
    return this.#db.transaction(() => {
      const row = this.#db.prepare("SELECT goal_id FROM goal_reservations WHERE id = ? AND state = 'open'").get(id) as Row | undefined;
      if (!row) return null;
      const stored = this.getGoal(stringValue(row, "goal_id"))!;
      const at = now.toISOString();
      this.#db.prepare("UPDATE goal_reservations SET state = ?, reported_tokens = ?, closed_at = ? WHERE id = ?")
        .run(result.sent ? "settled" : "released", tokens, at, id);
      if (!result.sent) return stored;
      const { usage } = stored;
      const goal = restoreGoal({ ...stored, revision: stored.revision + 1, updatedAt: at, usage: {
        tokens: usage.tokens + (tokens ?? 0), tokensComplete: usage.tokensComplete && tokens !== null, attempts: usage.attempts + 1,
        stepsWithoutProgress: result.progressed ? 0 : usage.stepsWithoutProgress + 1
      } });
      this.#update(goal, stored.revision);
      this.#insertEvent(sameStatusEvent(goal, "host"), "usage", goal.definitionVersion);
      return goal;
    }).immediate();
  }

  /** Oldest first. After a restart, the open ones are the turns whose end is unknown. */
  listGoalReservations(goalId: string): GoalReservation[] {
    return (this.#db.prepare("SELECT * FROM goal_reservations WHERE goal_id = ? ORDER BY created_at, id").all(goalId) as Row[]).map((row) => ({
      id: stringValue(row, "id"), goalId: stringValue(row, "goal_id"), definitionVersion: Number(row.definition_version),
      estimatedTokens: Number(row.estimated_tokens), state: stringValue(row, "state") as GoalReservation["state"],
      reportedTokens: row.reported_tokens === null ? null : Number(row.reported_tokens), createdAt: stringValue(row, "created_at"), closedAt: textOrNull(row, "closed_at")
    }));
  }

  /** A folder named by a criterion of a goal that has not ended. */
  usesDirectory(directoryId: string): boolean {
    return this.#db.prepare(`SELECT 1 FROM goals g JOIN goal_versions v ON v.goal_id = g.id AND v.version = g.definition_version,
      json_each(v.definition_json, '$.criteria') c
      WHERE g.status NOT IN ('completed', 'failed', 'cancelled', 'expired') AND json_extract(c.value, '$.directoryId') = ? LIMIT 1`).get(directoryId) !== undefined;
  }

  /** Open turns, and the tokens to count besides the reported ones: open estimates and those of turns that reported nothing. */
  #commitment(goalId: string): { open: number; tokens: number } {
    return this.#db.prepare(`SELECT COALESCE(SUM(state = 'open'), 0) AS open, COALESCE(SUM(estimated_tokens), 0) AS tokens FROM goal_reservations
      WHERE goal_id = ? AND (state = 'open' OR state = 'settled' AND reported_tokens IS NULL)`).get(goalId) as { open: number; tokens: number };
  }

  /** Only what the database knows. The folder of an Area and the registered providers are checked by the service. */
  #assertReferences(definition: GoalDefinition): void {
    const { projectId } = definition;
    const project = this.#db.prepare("SELECT id FROM projects WHERE id = ?").get(projectId);
    const directoryIds = this.#db.prepare("SELECT id FROM project_directories WHERE project_id = ?").pluck().all(projectId) as string[];
    const areas = this.#db.prepare("SELECT id, project_id, directory_id, name, path, archived_at FROM project_areas WHERE project_id = ?").all(projectId) as Row[];
    assertGoalReferences(definition, {
      project: project ? { id: projectId, directoryIds } : null,
      areas: areas.map((row) => ({ id: stringValue(row, "id"), projectId: stringValue(row, "project_id"), directoryId: stringValue(row, "directory_id"),
        name: stringValue(row, "name"), path: stringValue(row, "path"), state: row.archived_at === null ? "active" : "archived" })),
      providers: definition.allowedProviders
    });
  }

  #update(goal: Goal, expectedRevision: number): void {
    const { changes } = this.#db.prepare(`UPDATE goals SET revision = @revision, definition_version = @definitionVersion, status = @status,
      state_json = @state, updated_at = @updatedAt WHERE id = @id AND revision = @expectedRevision`).run({ ...columns(goal), expectedRevision });
    if (changes !== 1) throw conflict("A meta mudou. Recarregue antes de continuar.");
  }

  #insertVersion(goal: Goal): void {
    this.#db.prepare("INSERT INTO goal_versions (goal_id, version, definition_json, created_at) VALUES (?, ?, ?, ?)")
      .run(goal.id, goal.definitionVersion, JSON.stringify(goal.definition), goal.updatedAt);
    const area = this.#db.prepare("INSERT INTO goal_areas (goal_id, version, area_id) VALUES (?, ?, ?)");
    for (const areaId of goal.definition.areaIds) area.run(goal.id, goal.definitionVersion, areaId);
  }

  #insertEvent(event: GoalEvent, action: GoalAuditAction, definitionVersion: number): void {
    this.#db.prepare(`INSERT INTO goal_events (goal_id, revision, action, definition_version, from_status, to_status, actor, reason, at)
      VALUES (@goalId, @revision, @action, @definitionVersion, @from, @to, @actor, @reason, @at)`).run({ ...event, action, definitionVersion });
  }
}

function assertSameChange(expected: GoalChange, goal: Goal, event: GoalEvent): void {
  if (!isDeepStrictEqual(expected.goal, goal) || !isDeepStrictEqual(expected.event, event)) {
    throw conflict("A mudança da meta não corresponde às regras de estado. Nada foi gravado.");
  }
}

function sameStatusEvent(goal: Goal, actor: GoalActor): GoalEvent {
  return { goalId: goal.id, revision: goal.revision, from: goal.status, to: goal.status, actor, reason: null, at: goal.updatedAt };
}

/** The definition lives in its own version; what has a column is not repeated in the JSON. */
function columns(goal: Goal) {
  const { statusReason, statusChangedAt, approval, usage, completion } = goal;
  return { id: goal.id, revision: goal.revision, definitionVersion: goal.definitionVersion, status: goal.status, updatedAt: goal.updatedAt,
    state: JSON.stringify({ statusReason, statusChangedAt, approval, usage, completion }) };
}

/** The original parser error could repeat part of the record. */
function parseJson(row: Row, key: string): unknown {
  try { return JSON.parse(stringValue(row, key)); } catch { throw new Error("Registro de meta ilegível."); }
}

function fromRow(row: Row): Goal {
  const goal = restoreGoal({
    ...parseJson(row, "state_json") as object, schemaVersion: row.schema_version, id: row.id, revision: row.revision, definitionVersion: row.definition_version,
    definition: parseJson(row, "definition_json"), status: row.status, createdAt: row.created_at, updatedAt: row.updated_at
  });
  if (goal.definition.projectId !== row.project_id) throw new Error("Registro de meta inconsistente: projeto diferente.");
  return goal;
}
