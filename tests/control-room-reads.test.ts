import * as fs from "node:fs";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import Database from "better-sqlite3";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { seedControlRoom } from "../scripts/benchmark-data.js";
import { createControlRoomServer } from "../src/control-room/local-api.js";
import { ControlRoomService } from "../src/core/control-room-service.js";
import type { DispatchAttempt, ExecutionHistoryPage } from "../src/core/control-room.js";
import { SqliteControlRoomStore } from "../src/persistence/sqlite-control-room-store.js";

const disk = vi.hoisted(() => ({ onResolve: null as ((path: string) => void) | null }));
vi.mock("node:fs", async (importOriginal) => {
  const original = await importOriginal<typeof fs>();
  const realpathSync = Object.assign((path: string) => { disk.onResolve?.(path); return original.realpathSync(path); }, { native: original.realpathSync.native });
  return { ...original, default: { ...original, realpathSync }, realpathSync };
});

let directory: string;
const stores: SqliteControlRoomStore[] = [];
beforeEach(async () => { directory = await mkdtemp(join(tmpdir(), "eleazar-leituras-")); });
afterEach(async () => {
  disk.onResolve = null;
  vi.restoreAllMocks();
  for (const store of stores.splice(0)) store.close();
  await rm(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

const pathOf = (name: string) => join(directory, `${name}.sqlite`);
function open(name = "control-room"): SqliteControlRoomStore {
  const store = new SqliteControlRoomStore(pathOf(name));
  stores.push(store);
  return store;
}
/** Work of another connection, as another process would do it. */
function elsewhere<T>(work: (db: Database.Database) => T, name = "control-room"): T {
  const db = new Database(pathOf(name), { timeout: 100 });
  try { return work(db); } finally { db.close(); }
}
function seeded(tasks: number): SqliteControlRoomStore {
  const store = open(`dados-${tasks}`);
  elsewhere((db) => seedControlRoom(db, { projects: 4, tasks, executionsPerTask: 5 }), `dados-${tasks}`);
  return store;
}
/** Statements prepared by the store while `run` works; every read of the store prepares its own. */
function statements(run: () => unknown): string[] {
  const prepare = vi.spyOn(Database.prototype, "prepare");
  try { run(); return prepare.mock.calls.map(([sql]) => sql); } finally { prepare.mockRestore(); }
}
const attempt = (taskId: string, name: string): DispatchAttempt => ({
  leaseId: `lease-${name}`, usesWorktree: false,
  transition: { id: `transition-${name}`, taskId, fromStatus: "queued", fromDispatchLease: null, toStatus: "planning", actor: "teste", reason: null, createdAt: "2026-01-01T00:00:00.000Z" },
  decision: { id: `decision-${name}`, taskId, selectedProvider: "codex", reason: "teste", candidates: [], requestedActions: [], createdAt: "2026-01-01T00:00:00.000Z" },
  execution: { id: `execution-${name}`, taskId, leaseId: `lease-${name}`, provider: "codex", status: "planned", startedAt: null, finishedAt: null, summary: null }
});

describe("snapshot", () => {
  it("faz o mesmo número de consultas com 10 ou 100 tarefas e nunca lê a saída completa", () => {
    const counts = [10, 100].map((tasks) => {
      const service = new ControlRoomService(seeded(tasks));
      const sql = statements(() => expect(service.snapshot(true).executions).toHaveLength(tasks * 5));
      expect(sql.filter((text) => /SELECT \*.*FROM executions|\boutput\b/s.test(text))).toEqual([]);
      return sql.length;
    });
    expect(counts[0]).toBe(counts[1]);
    expect(counts[0]).toBeLessThanOrEqual(10);
  });

  it("mantém a forma e a ordem anteriores: rodadas por tarefa, da mais nova para a mais antiga", () => {
    const store = seeded(10);
    const snapshot = new ControlRoomService(store).snapshot();
    expect(snapshot.tasks.map((task) => task.id)).toEqual(store.listTasks().map((task) => task.id));
    const executions = snapshot.tasks.flatMap((task) => store.listExecutions(task.id));
    expect(snapshot.executions).toEqual(executions.map(({ output: _output, ...execution }) => execution));
    expect(snapshot.logs).toEqual(executions.flatMap((execution) => store.listLogs(execution.id)));
    expect(snapshot.tasks.every((task) => JSON.stringify(task) === JSON.stringify(store.getTask(task.id)))).toBe(true);
    expect(snapshot.projects.every((project) => JSON.stringify(project) === JSON.stringify(store.getProject(project.id)))).toBe(true);
    expect(store.listTasks("project-000001")).toEqual(snapshot.tasks.filter((task) => task.projectId === "project-000001"));
  });

  it("usa os índices nas buscas por tarefa e por execução", () => {
    seeded(10);
    elsewhere((db) => {
      const plan = (sql: string) => (db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all("x") as Array<{ detail: string }>).map((row) => row.detail).join(" ");
      for (const [table, column] of [["executions", "task_id"], ["execution_logs", "execution_id"], ["execution_permissions", "execution_id"], ["task_transitions", "task_id"],
        ["delegation_decisions", "task_id"], ["task_outbound_actions", "task_id"], ["task_outbound_actions", "status"], ["task_directory_scopes", "directory_id"], ["tasks", "project_id"]]) {
        expect(plan(`SELECT * FROM ${table} WHERE ${column} = ?`)).toContain("USING INDEX");
      }
    }, "dados-10");
  });
});

describe("somas e buscas diretas", () => {
  it("soma tokens por provedor no total e no período, sem incluir o limite final", () => {
    const store = seeded(10);
    const executions = store.listTasks().flatMap((task) => store.listExecutions(task.id)).filter((item) => item.provider === "codex");
    const sum = (items: typeof executions) => items.reduce((total, item) => total + (item.usage?.total ?? 0), 0);
    const moments = executions.map((item) => item.finishedAt!).sort();
    const [since, until] = [moments[2]!, moments[6]!];
    expect(store.tokensByProvider(since, until).get("codex")).toEqual({ total: sum(executions),
      period: sum(executions.filter((item) => item.finishedAt! >= since && item.finishedAt! < until)) });
    expect(store.tokensByProvider(since, until).get("ausente")).toBeUndefined();
  });

  it("encontra a última rodada de cada tarefa e a rodada em andamento do provedor", () => {
    const store = seeded(10);
    const ids = ["task-000007", "ausente", "task-000002"];
    expect(store.listLatestExecutions(ids).map((item) => item.id)).toEqual([store.listExecutions("task-000007")[0]!.id, store.listExecutions("task-000002")[0]!.id]);
    expect(store.listLatestExecutions([])).toEqual([]);
    expect(store.hasRunningExecution("codex")).toBe(false);
    elsewhere((db) => db.exec("UPDATE tasks SET dispatch_lease = 'l' WHERE id = 'task-000002'; UPDATE executions SET status = 'running', provider = 'codex' WHERE id = 'execution-000014'"), "dados-10");
    expect(store.hasRunningExecution("codex")).toBe(true);
    expect(store.hasRunningExecution("claude")).toBe(false);
  });
});

describe("histórico paginado", () => {
  it("percorre todas as rodadas sem repetir nem pular, mesmo com uma rodada nova no meio", () => {
    const store = seeded(10);
    const first = store.listExecutionHistory({ limit: 20 });
    expect(first.items[0]).toMatchObject({ execution: { id: "execution-000049" }, taskTitle: "Tarefa 9", projectId: "project-000001", lastLog: { message: "Registro 1 da execução 49." } });
    expect(first.items[0]!.execution).not.toHaveProperty("output");
    store.createExecution({ id: "nova", taskId: "task-000000", leaseId: null, provider: null, status: "failed", startedAt: null, finishedAt: null, summary: null });
    const seen = first.items.map((item) => item.execution.id);
    for (let cursor = first.nextCursor; cursor !== null;) {
      const page = store.listExecutionHistory({ limit: 20, before: cursor });
      seen.push(...page.items.map((item) => item.execution.id));
      cursor = page.nextCursor;
    }
    expect(seen).toEqual(Array.from({ length: 50 }, (_, index) => `execution-${String(49 - index).padStart(6, "0")}`));
    expect(store.listExecutionHistory({ limit: 1 }).items[0]).toMatchObject({ execution: { id: "nova" }, lastLog: null });
  });

  it("atende a API local, filtra por tarefa, valida os parâmetros e não mostra tarefas de Área", async () => {
    const store = seeded(10);
    const server = createControlRoomServer(new ControlRoomService(store));
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    try {
      const address = server.address();
      if (!address || typeof address === "string") throw new Error("Endereço local indisponível");
      const get = (query: string) => fetch(`http://127.0.0.1:${address.port}/api/control-room/executions${query}`);
      const page = await (await get("")).json() as ExecutionHistoryPage;
      expect(page.items).toHaveLength(50);
      expect(page.nextCursor).toBeNull();
      const task = await (await get("?taskId=task-000003&limit=2")).json() as ExecutionHistoryPage;
      expect(task.items.map((item) => item.execution.id)).toEqual(["execution-000019", "execution-000018"]);
      const rest = await (await get(`?taskId=task-000003&limit=200&before=${task.nextCursor}`)).json() as ExecutionHistoryPage;
      expect(rest.items).toHaveLength(3);
      for (const query of ["?limit=0", "?limit=201", "?limit=abc", "?before=-1", "?before=", "?limit=1&limit=2"]) expect((await get(query)).status, query).toBe(400);
      expect((await get("?areaId=x")).status).toBe(400);

      elsewhere((db) => db.exec(`INSERT INTO project_areas (id, project_id, directory_id, name, path, root_identity) VALUES ('area', 'project-000001', 'project-000001-dir-0', 'Área', '', 'x');
        UPDATE tasks SET area_id = 'area' WHERE id = 'task-000009'`), "dados-10");
      const general = await (await get("")).json() as ExecutionHistoryPage;
      expect(general.items).toHaveLength(45);
      expect(general.items.some((item) => item.execution.taskId === "task-000009")).toBe(false);
    } finally {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});

describe("ocupação das pastas", () => {
  async function occupied() {
    const store = open();
    const service = new ControlRoomService(store, undefined, { useWorktrees: false });
    const folders = [join(directory, "pai"), join(directory, "pai", "filha")];
    await mkdir(folders[1]!, { recursive: true });
    const [parent, child] = folders.map((path, index) => service.registerProject({ name: `Projeto ${index}`, path, isolation: "direct" }));
    const task = (project: typeof parent, title: string) => service.createTask({ projectId: project!.id, title, prompt: "Planeje a etapa" });
    return { store, parent: parent!, child: child!, first: task(parent, "Primeira"), second: task(child, "Segunda") };
  }

  it("não lê ações encerradas, nem quando o registro delas está corrompido", async () => {
    const { store, parent, child, first } = await occupied();
    const action = (id: string, status: string, targets: string) => elsewhere((db) => db.prepare(`INSERT INTO task_outbound_actions (id, task_id, kind, status, targets_json, requested_by, created_at)
      VALUES (?, ?, 'commit', ?, ?, 'teste', '2026-01-01T00:00:00.000Z')`).run(id, first.id, status, targets));
    for (const status of ["completed", "failed", "rejected"]) action(status, status, "{ilegível");
    const shared = [parent.directories[0]!.id];
    expect(store.hasActivePublicationForDirectories(shared)).toBe(false);
    action("pendente", "pending", JSON.stringify([{ directoryId: child.directories[0]!.id, direct: {} }]));
    expect(store.hasActivePublicationForDirectories(shared)).toBe(true);
    expect(store.hasActivePublicationForDirectories(shared, "pendente")).toBe(false);
    expect(store.listActiveOutboundActions().map((item) => item.id)).toEqual(["pendente"]);
  });

  it("resolve as pastas sem segurar o banco e vê a reserva feita enquanto resolvia", async () => {
    const { store, first, second } = await occupied();
    const other = open();
    let reserved: unknown;
    disk.onResolve = () => {
      disk.onResolve = null;
      // Another connection writes in the middle of the resolution: with a transaction open it would fail or be ignored.
      reserved = other.claimDispatch(first.id, attempt(first.id, "a"));
    };
    expect(store.claimDispatch(second.id, attempt(second.id, "b"))).toBeNull();
    expect(reserved).toMatchObject({ id: first.id, status: "planning" });
    expect(store.listExecutions(second.id)).toEqual([]);
  });

  it("recomeça quando uma pasta é cadastrada durante a resolução e desiste se elas não param de mudar", async () => {
    const { store, first } = await occupied();
    let added = 0;
    const register = () => elsewhere((db) => db.prepare(`INSERT INTO project_directories (id, project_id, name, path, position, created_at)
      VALUES (?, ?, 'Nova', ?, ?, '2026-01-01T00:00:00.000Z')`).run(`nova-${added}`, first.projectId, join(directory, `nova-${added}`), 10 + added++));
    disk.onResolve = register;
    expect(() => store.claimDispatch(first.id, attempt(first.id, "a"))).toThrow("mudaram durante a reserva");
    expect(store.getTask(first.id)).toMatchObject({ status: "queued", dispatchLease: null });
    disk.onResolve = () => { disk.onResolve = null; register(); };
    expect(store.claimDispatch(first.id, attempt(first.id, "a"))).toMatchObject({ status: "planning" });
  });

  it("uma tarefa isolada não consulta o disco para reservar", async () => {
    const { store, first } = await occupied();
    const resolved = vi.fn();
    disk.onResolve = resolved;
    expect(store.claimDispatch(first.id, { ...attempt(first.id, "a"), usesWorktree: true })).toMatchObject({ usesWorktree: true });
    expect(resolved).not.toHaveBeenCalled();
  });
});
