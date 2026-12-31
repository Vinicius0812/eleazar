import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import Database from "better-sqlite3";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { cliConsumption } from "../src/cli-consumption.js";
import type { AutonomyPolicy, EffectiveAutonomy } from "../src/core/autonomy-rules.js";
import { startedCallConsumption } from "../src/core/consumption.js";
import { createGoal, updateGoalDefinition } from "../src/core/goal.js";
import { goalAutonomy, restrictGoalAutonomy } from "../src/core/goal-policy.js";
import { transitionGoal } from "../src/core/goal-state.js";
import type { Goal, GoalActor, GoalChange, GoalCriterionCheck, GoalStatus } from "../src/core/goal-types.js";
import { currentSchemaVersion } from "../src/persistence/control-room-migrations.js";
import { SqliteControlRoomStore } from "../src/persistence/sqlite-control-room-store.js";

const start = new Date("2026-01-10T12:00:00.000Z");
const later = (minutes: number) => new Date(start.getTime() + minutes * 60_000);
const at = start.toISOString();
const input = {
  title: "Meta", objective: "Objetivo",
  criteria: [{ id: "guide", description: "Guia criado", kind: "file", directoryId: "dir-2", path: "docs/guia.md", expectation: "exists" }],
  projectId: "p1", areaIds: ["a1"], priority: "high",
  limits: { deadline: "2026-01-11T12:00:00.000Z", maxTokens: 1_000, maxAttempts: 3, maxStepsWithoutProgress: 2 },
  allowedProviders: ["sample-agent"], routingStrategy: "balanced", autonomyProfile: "supervised"
};
const status = (statusCode: number) => expect.objectContaining({ statusCode });

let directory: string;
let path: string;
let db: SqliteControlRoomStore;
beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), "eleazar-metas-"));
  path = join(directory, "control-room.sqlite");
  db = new SqliteControlRoomStore(path);
  const folder = (id: string) => ({ id, name: id, path: `/${id}`, createdAt: at, isGitRepository: false });
  db.createProject({ id: "p1", name: "Um", path: "/dir-1", isolation: "worktree", createdAt: at, directories: [folder("dir-1"), folder("dir-2")] });
  db.createProject({ id: "p2", name: "Dois", path: "/dir-3", isolation: "worktree", createdAt: at, directories: [folder("dir-3")] });
  db.createArea({ id: "a1", projectId: "p1", directoryId: "dir-1", name: "A", path: "src", rootIdentity: "x" });
  db.createArea({ id: "a2", projectId: "p2", directoryId: "dir-3", name: "B", path: "src", rootIdentity: "y" });
});
afterEach(async () => { db.close(); await rm(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); });

function raw<T>(work: (connection: Database.Database) => T): T {
  const connection = new Database(path);
  try { return work(connection); } finally { connection.close(); }
}
function reopen(): void { db.close(); db = new SqliteControlRoomStore(path); }
function create(fields: Record<string, unknown> = {}, id = "g1"): Goal {
  const change = createGoal({ ...input, ...fields }, { id, now: start });
  db.goals.createGoal(change);
  return change.goal;
}
const step = (goal: Goal, to: GoalStatus, actor: GoalActor, minute: number, checks?: GoalCriterionCheck[]): GoalChange =>
  transitionGoal(goal, { to, actor, expectedRevision: goal.revision, reason: "motivo", ...(checks ? { checks } : {}) }, later(minute));
function move(goal: Goal, ...args: [GoalStatus, GoalActor, number, GoalCriterionCheck[]?]): Goal {
  const change = step(goal, ...args);
  expect(db.goals.replaceGoal(change, goal.revision)).toBe(true);
  return change.goal;
}
function running(fields: Record<string, unknown> = {}): Goal {
  const waiting = move(move(create(fields), "planning", "operator", 1), "waiting_approval", "host", 2);
  return move(move(waiting, "ready", "operator", 3), "running", "host", 4);
}
const met = (minute: number): GoalCriterionCheck[] =>
  [{ criterionId: "guide", definitionVersion: 1, checkedAt: later(minute).toISOString(), kind: "file", exists: true }];
const reserve = (goal: Goal, id: string, estimatedTokens: number, minute = 5) =>
  db.goals.reserveGoalTurn({ id, goalId: goal.id, expectedRevision: goal.revision, estimatedTokens }, later(minute));

describe("esquema de metas", () => {
  it("leva um banco da versão 6 à atual sem alterar o consumo nem os cadastros", () => {
    db.consumption.record([startedCallConsumption({ callId: "c1", origin: "cli_run", model: null, startedAt: at }, "codex")]);
    const tables = ["projects", "project_directories", "project_areas", "consumption_records"];
    const rows = () => raw((connection) => tables.map((table) => connection.prepare(`SELECT * FROM ${table} ORDER BY id`).all()));
    const before = rows();
    db.close();
    raw((connection) => {
      connection.pragma("foreign_keys = OFF");
      connection.exec("DROP TABLE goal_plan_decisions; DROP TABLE goal_plans; DROP TABLE goal_reservations; DROP TABLE goal_events; DROP TABLE goal_areas; DROP TABLE goal_versions; DROP TABLE goals");
      connection.pragma("user_version = 6");
    });
    db = new SqliteControlRoomStore(path);
    expect(rows()).toEqual(before);
    expect(raw((connection) => connection.pragma("user_version", { simple: true }))).toBe(currentSchemaVersion);
    expect(db.goals.listGoals({ limit: 10 })).toEqual([]);
    create();
    expect(raw((connection) => connection.pragma("foreign_key_check"))).toEqual([]);
  });

  it("uma falha no passo mantém a versão 6 intacta", () => {
    db.close();
    raw((connection) => {
      connection.pragma("foreign_keys = OFF");
      connection.exec("DROP TABLE goal_plan_decisions; DROP TABLE goal_plans; DROP TABLE goal_reservations; DROP TABLE goal_events; DROP TABLE goal_areas; DROP TABLE goal_versions; DROP TABLE goals; CREATE TABLE goals_by_project (id TEXT)");
      connection.pragma("user_version = 6");
    });
    const schema = () => raw((connection) => [connection.pragma("user_version", { simple: true }), connection.prepare("SELECT name, sql FROM sqlite_master ORDER BY name").all()]);
    const before = schema();
    expect(() => new SqliteControlRoomStore(path)).toThrow("goals_by_project");
    expect(schema()).toEqual(before);
    raw((connection) => connection.exec("DROP TABLE goals_by_project"));
    db = new SqliteControlRoomStore(path);
  });

  it("o terminal continua lendo o orçamento de um banco da versão 6 ainda não migrado", () => {
    db.consumption.saveSettings({ ...db.consumption.settings(), stage: "budget" });
    raw((connection) => {
      connection.pragma("user_version = 6");
      connection.exec("UPDATE consumption_settings SET settings_json = 'ilegível'");
    });
    // Reaching the unreadable settings proves that the version did not skip the budget in silence.
    const consumption = cliConsumption(directory, { ELEAZAR_CONTROL_ROOM_DATA_DIR: directory })!;
    expect(() => consumption.refusal!({ provider: "codex", projectId: null })).toThrow("ilegível");
  });
});

describe("persistência de metas", () => {
  it("preserva meta, versões e auditoria depois de reiniciar", () => {
    const draft = create();
    const edited = updateGoalDefinition(draft, { ...input, title: "Outra", areaIds: [] }, draft.revision, later(1));
    expect(db.goals.replaceGoal(edited, 1)).toBe(true);
    const planning = move(edited.goal, "planning", "operator", 2);
    reopen();
    expect(db.goals.getGoal("g1")).toEqual(planning);
    expect(db.goals.listGoalDefinitions("g1")).toMatchObject([{ version: 1, definition: { title: "Meta", areaIds: ["a1"] } }, { version: 2, definition: { title: "Outra", areaIds: [] } }]);
    expect(db.goals.listGoalEvents("g1")).toMatchObject([
      { revision: 1, action: "created", from: null, definitionVersion: 1 }, { revision: 2, action: "defined", definitionVersion: 2 },
      { revision: 3, action: "moved", from: "draft", to: "planning", reason: "motivo" }]);
    for (const sql of ["DELETE FROM goal_events", "UPDATE goal_events SET reason = 'x'", "DELETE FROM goal_versions", "UPDATE goal_versions SET definition_json = '{}'"]) {
      expect(() => raw((connection) => connection.exec(sql))).toThrow("append-only");
    }
  });

  it("recusa projeto, Área e pasta de fora e não deixa nada gravado", () => {
    expect(() => create({ projectId: "nenhum" })).toThrow(status(404));
    expect(() => create({ areaIds: ["a2"] })).toThrow(status(400));
    expect(() => create({ criteria: [{ ...input.criteria[0], directoryId: "dir-3" }] })).toThrow(status(400));
    db.archiveArea("a1", at);
    expect(() => create()).toThrow(status(409));
    expect(db.goals.listGoals({ limit: 10 })).toEqual([]);
    expect(db.goals.listGoalEvents("g1")).toEqual([]);
  });

  it("confere os cadastros de novo antes de planejar e protege a pasta de um critério", () => {
    const draft = create();
    expect(db.isDirectoryInUse("dir-2")).toBe(true);
    db.archiveArea("a1", at);
    expect(() => db.goals.replaceGoal(step(draft, "planning", "operator", 1), 1)).toThrow(status(409));
    move(draft, "cancelled", "operator", 1);
    expect(db.isDirectoryInUse("dir-2")).toBe(false);
  });

  it("só uma de duas conexões grava a mesma revisão, e o evento falho desfaz a meta", () => {
    const draft = create();
    const other = new SqliteControlRoomStore(path);
    try {
      const planned = step(draft, "planning", "operator", 1);
      const cancelled = step(draft, "cancelled", "operator", 1);
      expect([other.goals.replaceGoal(planned, 1), db.goals.replaceGoal(cancelled, 1)]).toEqual([true, false]);
      expect(db.goals.getGoal("g1")).toEqual(planned.goal);
      expect(db.goals.listGoalEvents("g1")).toHaveLength(2);
      raw((connection) => connection.exec("CREATE TRIGGER falha BEFORE INSERT ON goal_events BEGIN SELECT RAISE(ABORT, 'falha injetada'); END"));
      expect(() => db.goals.replaceGoal(step(planned.goal, "draft", "operator", 2), 2)).toThrow("falha injetada");
      expect(other.goals.getGoal("g1")).toEqual(planned.goal);
    } finally { other.close(); }
  });

  it("não grava aprovação, consumo ou conclusão que as regras não produzem", () => {
    const goal = running();
    const paused = step(goal, "paused", "host", 5);
    const forged: GoalChange[] = [
      { ...paused, goal: { ...paused.goal, usage: { ...goal.usage, tokens: 999 } } },
      { ...paused, event: { ...paused.event, reason: "outro" } },
      { goal: { ...paused.goal, definition: { ...goal.definition, limits: { ...goal.definition.limits, maxTokens: 9_999 } } }, event: paused.event }
    ];
    for (const change of forged) expect(() => db.goals.replaceGoal(change, goal.revision)).toThrow(status(409));
    const done = step(goal, "completed", "host", 6, met(5));
    expect(() => db.goals.replaceGoal({ ...done, goal: { ...done.goal, completion: { ...done.goal.completion!, checks: [] } } }, goal.revision)).toThrow("critérios");
    expect(() => db.goals.replaceGoal({ ...done, event: { ...done.event, actor: "operator" } }, goal.revision)).toThrow(status(403));
    expect(db.goals.getGoal("g1")).toEqual(goal);
  });

  it("não lê um registro adulterado", () => {
    create();
    raw((connection) => connection.exec("UPDATE goals SET status = 'running'"));
    expect(() => db.goals.getGoal("g1")).toThrow("falta a aprovação");
  });

  it("arquiva só metas encerradas, sem apagar o histórico", () => {
    const draft = create();
    expect(() => db.goals.archiveGoal("g1", 1, later(1))).toThrow(status(409));
    const cancelled = move(draft, "cancelled", "operator", 1);
    expect(db.goals.archiveGoal("g1", 1, later(2))).toBe(false);
    expect(db.goals.archiveGoal("g1", cancelled.revision, later(2))).toBe(true);
    expect(() => db.goals.archiveGoal("g1", cancelled.revision + 1, later(3))).toThrow("já está arquivada");
    reopen();
    expect(db.goals.listGoals({ limit: 10 })).toEqual([]);
    expect(db.goals.listGoals({ archived: true, projectId: "p1", statuses: ["cancelled"], limit: 10 })).toMatchObject([{ id: "g1", revision: 3 }]);
    expect(db.goals.listGoalEvents("g1").map(({ action }) => action)).toEqual(["created", "moved", "archived"]);
  });
});

describe("reservas da meta", () => {
  it("só reserva em execução e dentro dos limites, somando o que está aberto", () => {
    expect(() => reserve(create({}, "g0"), "r0", 1)).toThrow(status(409));
    const goal = running();
    expect(() => reserve(goal, "r1", Number.NaN)).toThrow(status(400));
    reserve(goal, "r1", 600);
    expect(() => reserve(goal, "r1", 1)).toThrow(status(409));
    expect(() => reserve(goal, "r2", 401)).toThrow("tokens");
    reserve(goal, "r2", 200);
    reserve(goal, "r3", 200);
    expect(() => reserve(goal, "r4", 1)).toThrow("attempts");
    expect(db.goals.closeGoalReservation("r1", { sent: false }, later(6))).toEqual(goal);
    reserve(goal, "r4", 1);
    expect(() => reserve(goal, "r5", 1)).toThrow("attempts");
    expect(() => reserve(goal, "r5", 1, 24 * 60)).toThrow("deadline");
  });

  it("a reserva aberta sobrevive ao reinício, impede concluir e conta uma única vez", () => {
    const goal = running();
    reserve(goal, "r1", 700);
    reopen();
    expect(db.goals.listGoalReservations("g1")).toMatchObject([{ id: "r1", state: "open", estimatedTokens: 700 }]);
    expect(() => db.goals.replaceGoal(step(goal, "completed", "host", 6, met(5)), goal.revision)).toThrow(status(409));
    const settled = db.goals.closeGoalReservation("r1", { sent: true, tokens: null, progressed: false }, later(6))!;
    expect(settled).toMatchObject({ revision: goal.revision + 1, usage: { tokens: 0, tokensComplete: false, attempts: 1, stepsWithoutProgress: 1 } });
    expect(db.goals.closeGoalReservation("r1", { sent: true, tokens: 50, progressed: true }, later(7))).toBeNull();
    // What was not reported keeps the estimate committed.
    expect(() => reserve(settled, "r2", 301, 7)).toThrow("tokens");
    reserve(settled, "r2", 300, 7);
    const stopped = db.goals.closeGoalReservation("r2", { sent: true, tokens: 10, progressed: false }, later(8))!;
    expect(() => reserve(stopped, "r3", 1, 9)).toThrow("no_progress");
    expect(db.goals.listGoalEvents("g1").at(-1)).toMatchObject({ action: "usage", actor: "host", from: "running", to: "running" });
    move(stopped, "completed", "host", 9, met(8));
  });

  it("duas conexões não passam juntas do limite", () => {
    const goal = running();
    const other = new SqliteControlRoomStore(path);
    try {
      other.goals.reserveGoalTurn({ id: "r1", goalId: "g1", expectedRevision: goal.revision, estimatedTokens: 600 }, later(5));
      expect(() => reserve(goal, "r2", 600)).toThrow("tokens");
    } finally { other.close(); }
  });
});

describe("política da meta", () => {
  const automatic: EffectiveAutonomy = { profile: "automatic", rules: { read: "allow", create: "allow", edit: "allow" }, paths: [{ path: "src/a", access: "deny" }] };
  it("o perfil restringe e nunca amplia", () => {
    expect(restrictGoalAutonomy(automatic, "supervised")).toMatchObject({ profile: "supervised", rules: { create: "ask", edit: "ask" }, paths: automatic.paths });
    const strict: EffectiveAutonomy = { profile: "advanced", rules: { read: "deny", create: "deny", edit: "ask" }, paths: [] };
    for (const profile of ["supervised", "automatic", "advanced"] as const) {
      expect(restrictGoalAutonomy(strict, profile)).toEqual(strict);
      expect(restrictGoalAutonomy(null, profile)).toMatchObject({ rules: { create: "ask", edit: "ask" } });
    }
    expect(restrictGoalAutonomy(automatic, "automatic")).toEqual(automatic);
  });

  it("combina projeto e Área com a configuração atual", () => {
    const policy = (profile: AutonomyPolicy["profile"], rules: AutonomyPolicy["rules"] = {}): AutonomyPolicy => ({ profile, rules, paths: [] });
    const { definition } = create({ autonomyProfile: "automatic" });
    db.saveAutonomy("p1", policy("automatic"));
    expect(goalAutonomy(db, definition)).toMatchObject([{ areaId: "a1", policy: { rules: { edit: "allow" } } }]);
    db.saveAreaAutonomy("a1", policy("advanced", { edit: "deny" }));
    expect(goalAutonomy(db, definition)).toMatchObject([{ areaId: "a1", policy: { rules: { edit: "deny" } } }]);
    expect(goalAutonomy(db, { ...definition, areaIds: [] })).toMatchObject([{ areaId: null, policy: { rules: { edit: "allow" } } }]);
    expect(() => goalAutonomy(db, { ...definition, areaIds: ["a2"] })).toThrow("Área não encontrada");
  });
});
