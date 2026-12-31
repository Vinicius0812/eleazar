import { mkdir, mkdtemp, rm } from "node:fs/promises";
import type { Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { LocalGoalPlanService } from "../src/control-room/goal-plans.js";
import { LocalGoalService } from "../src/control-room/goals.js";
import { createControlRoomApi } from "../src/control-room/local-api.js";
import { ProjectAreas } from "../src/control-room/project-areas.js";
import { ControlRoomService } from "../src/core/control-room-service.js";
import type { LocalProject } from "../src/core/control-room.js";
import {
  goalActions, goalPresetIds, goalPresets, guardedGoalActions, implementedGoalActions, resolveGoalPermissions, type GoalPermissionChoice, type GoalPermissionMatrix
} from "../src/core/goal-permissions.js";
import type { GoalPlanView } from "../src/core/goal-plan-types.js";
import type { Goal } from "../src/core/goal-types.js";
import { SqliteControlRoomStore } from "../src/persistence/sqlite-control-room-store.js";

const now = new Date("2026-01-10T12:00:00.000Z");
const status = (statusCode: number) => expect.objectContaining({ statusCode });
const custom = (change: Partial<GoalPermissionMatrix> = {}): GoalPermissionChoice => ({ preset: "custom", matrix: { ...goalPresets.development.matrix, ...change } });

let home: string;
let store: SqliteControlRoomStore;
let service: ControlRoomService;
let goals: LocalGoalService;
let plans: LocalGoalPlanService;
let project: LocalProject;
let areaId: string;
const servers: Server[] = [];

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), "eleazar-permissoes-"));
  await mkdir(join(home, "um", "src"), { recursive: true });
  store = new SqliteControlRoomStore(join(home, "dados", "control-room.sqlite"));
  service = new ControlRoomService(store);
  project = service.registerProject({ name: "Um", path: join(home, "um") });
  areaId = new ProjectAreas(service).create(project.id, project.directories[0]!.id, "src", "Código").id;
  const options = { store: store.goals, service, providers: () => ["sample-agent"], now: () => now };
  goals = new LocalGoalService(options);
  plans = new LocalGoalPlanService({ ...options, goals });
});
afterEach(async () => {
  for (const server of servers.splice(0)) await new Promise<void>((resolve) => { server.close(() => resolve()); server.closeAllConnections(); });
  store.close();
  await rm(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

const input = (change: object = {}) => ({
  title: "Meta", objective: "Objetivo", projectId: project.id, areaIds: [areaId], priority: "normal", criteria: [{ id: "ok", description: "Revisão", kind: "operator_review" }],
  limits: { deadline: "2026-01-11T12:00:00.000Z", maxTokens: 10_000, maxAttempts: 10, maxStepsWithoutProgress: 2 },
  allowedProviders: ["sample-agent"], routingStrategy: "balanced", autonomyProfile: "automatic", ...change
});
function save(goal: Goal, edit = false): GoalPlanView {
  const { revision } = plans.move(goal.id, "planning", { expectedRevision: goal.revision });
  return plans.save(goal.id, { expectedRevision: revision, previousVersion: null, plan: { summary: "Resumo", steps: [{
    id: "a", title: "Etapa", description: "Descrição", instructions: "Fazer", projectId: project.id, areaIds: [areaId], dependsOn: [], goalCriterionIds: ["ok"], criteria: [],
    suggested: null, estimates: { tokens: null, durationMinutes: null }, limits: { maxTokens: 1_000, maxDurationMinutes: 60, maxAttempts: 2 },
    permissions: { create: false, edit, targets: edit ? [{ areaId, directoryId: null, path: "novo" }] : [] }, priority: "normal"
  }] } });
}
const approve = (view: GoalPlanView) => plans.decide(view.goal.id, { expectedRevision: view.goal.revision, planVersion: view.record!.plan.version,
  definitionVersion: view.goal.definitionVersion, decision: "approved" });
const actionsOf = (id: string) => goals.details(id).permissions![0]!.actions;

describe("matriz de permissões", () => {
  it("nenhum perfil libera ações externas nem arquivos sensíveis, e só o que está disponível pede aprovação", () => {
    for (const id of goalPresetIds) {
      const { matrix } = goalPresets[id];
      expect(Object.keys(matrix).sort()).toEqual([...goalActions].sort());
      for (const action of guardedGoalActions) expect(matrix[action], `${id}: ${action}`).not.toBe("allow");
      const resolved = resolveGoalPermissions([{ level: "goal", rules: matrix }]);
      for (const action of goalActions) if (!implementedGoalActions.has(action)) expect(resolved[action], `${id}: ${action}`).toMatchObject({ available: false, decision: "deny" });
    }
    expect([...implementedGoalActions]).toEqual(["read", "create", "edit"]);
    expect(resolveGoalPermissions([{ level: "goal", rules: goalPresets.supervised.matrix }]).edit).toMatchObject({ configured: "ask", available: true, decision: "ask" });
    expect(resolveGoalPermissions([{ level: "goal", rules: goalPresets.development.matrix }]).edit).toMatchObject({ configured: "allow", decision: "allow" });
    expect(Object.values(goalPresets.night.matrix)).not.toContain("ask");
  });

  it("vale a restrição mais forte, em qualquer nível, e o que ninguém menciona é negado", () => {
    for (const level of ["global", "project", "area", "goal", "step"] as const) {
      const levels = (["global", "project", "area", "goal", "step"] as const).map((item) => ({ level: item, rules: { edit: item === level ? "deny" as const : "allow" as const } }));
      expect(resolveGoalPermissions(levels).edit).toMatchObject({ configured: "deny", limitedBy: level });
    }
    const resolved = resolveGoalPermissions([{ level: "goal", rules: { read: "allow", push: "allow" } }]);
    expect(resolved.read).toEqual({ configured: "allow", limitedBy: null, available: true, decision: "allow" });
    expect(resolved.push).toMatchObject({ configured: "ask", limitedBy: "host", decision: "deny" });
    expect(resolved.deploy).toMatchObject({ configured: "deny", limitedBy: "host" });
  });
});

describe("escolha por meta", () => {
  it("uma meta sem escolha só lê, mantém a definição e a política da 10.3", () => {
    const goal = goals.create(input());
    expect(goals.get(goal.id).definition).not.toHaveProperty("permissions");
    expect(goals.details(goal.id).autonomy).toMatchObject([{ policy: { rules: { read: "allow", create: "ask", edit: "ask" } } }]);
    expect(actionsOf(goal.id)).toMatchObject({ read: { decision: "allow" }, edit: { configured: "deny", decision: "deny" }, commit: { decision: "deny" } });
  });

  it("combina global, projeto e Área, sem que o projeto afrouxe o global", () => {
    store.saveAutonomy(null, { profile: "advanced", rules: { create: "deny" }, paths: [{ path: "src/privado", access: "deny" }] });
    store.saveAutonomy(project.id, { profile: "automatic", rules: {}, paths: [] });
    const goal = goals.create(input({ permissions: { preset: "development" } }));
    expect(goals.details(goal.id).autonomy).toMatchObject([{ policy: { rules: { create: "deny" }, paths: [{ path: "privado", access: "deny" }] } }]);
    expect(actionsOf(goal.id).create).toMatchObject({ configured: "deny", limitedBy: "global" });
    store.saveAreaAutonomy(areaId, { profile: "advanced", rules: { read: "deny" }, paths: [] });
    expect(actionsOf(goal.id).read).toMatchObject({ decision: "deny", limitedBy: "area" });
  });

  it("a matriz da meta e a etapa restringem o plano", () => {
    expect(() => save(goals.create(input({ permissions: { preset: "review" } })), true)).toThrow("política");
    const view = save(goals.create(input({ permissions: { preset: "development" } })));
    expect(view.permissions).toMatchObject([{ stepId: "a", scopes: [{ areaId, actions: { read: { decision: "allow" }, edit: { configured: "deny", limitedBy: "step" } } }] }]);
  });

  it("recusa uma matriz incompleta, desconhecida ou que libere uma ação protegida", () => {
    for (const action of guardedGoalActions) {
      const permissions = { preset: "custom", matrix: { ...goalPresets.development.matrix, [action]: "allow" } };
      expect(() => goals.create(input({ permissions })), action).toThrow(status(400));
    }
    for (const permissions of [null, { preset: "outro" }, { preset: "custom" }, { preset: "custom", matrix: { read: "allow" } }, { preset: "reading", matrix: goalPresets.night.matrix }]) {
      expect(() => goals.create(input({ permissions })), JSON.stringify(permissions)).toThrow(status(400));
    }
  });

  it("sobrevive à releitura, e um cliente antigo não a apaga", () => {
    const goal = goals.create(input({ permissions: custom({ delete: "deny" }) }));
    expect(goals.get(goal.id)).toEqual(goal);
    const edited = goals.update(goal.id, input({ title: "Outra" }), goal.revision);
    expect(edited.definition).toMatchObject({ title: "Outra", permissions: custom({ delete: "deny" }) });
    expect(goals.get(goal.id)).toEqual(edited);
  });
});

describe("aprovação e políticas", () => {
  it("trocar o perfil exige reabrir a meta, o que descarta a aprovação", () => {
    const ready = approve(save(goals.create(input())));
    const { id } = ready.goal;
    expect(() => goals.choosePermissions(id, { preset: "development" }, ready.goal.revision)).toThrow(status(409));
    const draft = plans.move(id, "draft", { expectedRevision: ready.goal.revision, reason: "Trocar o perfil" });
    const changed = goals.choosePermissions(id, { preset: "development" }, draft.revision);
    expect(changed).toMatchObject({ approval: null, definitionVersion: 2, definition: { permissions: { preset: "development" } } });
    expect(plans.view(id)).toMatchObject({ obsolete: true, approval: null, permissions: null });
  });

  it("mudar a política global, do projeto ou da Área invalida a aprovação, e voltar atrás a restaura", () => {
    const { goal, record } = approve(save(goals.create(input())));
    const run = () => { plans.assertRunnable(goals.get(goal.id), record!, record!.plan.steps); };
    const policy = { profile: "automatic" as const, rules: {}, paths: [] };
    expect(run).not.toThrow();
    for (const change of [(value: typeof policy | null) => store.saveAutonomy(null, value), (value: typeof policy | null) => store.saveAutonomy(project.id, value),
      (value: typeof policy | null) => store.saveAreaAutonomy(areaId, value)]) {
      change(policy);
      expect(run).toThrow("política mudou");
      expect(plans.view(goal.id).approval).toBeNull();
      change(null);
      expect(run).not.toThrow();
    }
  });

  it("uma aprovação da 10.3, sem o registro das políticas, continua válida", () => {
    const view = save(goals.create(input()));
    const goal = store.goals.decideGoalPlan({ goalId: view.goal.id, expectedRevision: view.goal.revision, planVersion: 1, definitionVersion: 1, decision: "approved", reason: null, now }, () => undefined);
    expect(goal.approval).not.toHaveProperty("policy");
    store.saveAutonomy(project.id, { profile: "automatic", rules: {}, paths: [] });
    expect(plans.view(goal.id).approval).not.toBeNull();
    expect(() => plans.assertRunnable(goals.get(goal.id), view.record!, view.record!.plan.steps)).not.toThrow();
  });
});

describe("API de permissões", () => {
  it("lista os perfis e grava a escolha com a revisão", async () => {
    const server = createControlRoomApi({ service, goals });
    servers.push(server);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const base = `http://127.0.0.1:${(server.address() as { port: number }).port}/api/control-room/goals`;
    const post = (path: string, body: object) => fetch(`${base}${path}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
    const catalog = await (await fetch(`${base}/permissions`)).json() as { presets: Array<{ id: string }> };
    expect(catalog.presets.map(({ id }) => id)).toEqual([...goalPresetIds, "custom"]);
    const { id } = goals.create(input());
    const response = await post(`/${id}/permissions`, { expectedRevision: 1, permissions: { preset: "night" } });
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ revision: 2, definitionVersion: 2, definition: { permissions: { preset: "night" } } });
    expect((await post(`/${id}/permissions`, { expectedRevision: 1, permissions: { preset: "reading" } })).status).toBe(409);
    expect((await post(`/${id}/permissions`, { expectedRevision: 2 })).status).toBe(400);
    expect((await post(`/${id}/permissions`, { expectedRevision: 2, permissions: { preset: "reading" }, title: "Outro" })).status).toBe(400);
    expect((await fetch(`${base}/${id}/permissions`)).status).toBe(404);
  });
});
