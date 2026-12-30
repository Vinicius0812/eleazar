import type Database from "better-sqlite3";

import { builtInProviders } from "../src/adapters/built-in-providers.js";
import { createLocalControlRoomService } from "../src/control-room/local-service.js";
import { ControlRoomTaskExecutor } from "../src/control-room/task-executor.js";
import { taskKinds } from "../src/core/contracts.js";
import { Orchestrator } from "../src/core/orchestrator.js";
import { ProviderRegistry } from "../src/core/provider-registry.js";
import { feedbackRatings, type RoutingScope, type RoutingSimulationInput } from "../src/core/routing-intelligence-types.js";
import type { SqliteControlRoomStore } from "../src/persistence/sqlite-control-room-store.js";

const providers = ["codex", "claude"] as const;
const executionsPerTask = 4;
const dayMs = 86_400_000;
const id = (kind: string, index: number) => `${kind}-${String(index).padStart(6, "0")}`;
export const syntheticScope: RoutingScope = { projectId: "projeto-roteamento", areaId: null, kind: "implementation" };
export const syntheticModel = (provider: string, index: number) => `${provider}-sintetico-${index}`;
export const syntheticHypothesis: RoutingSimulationInput = { prompt: "", settings: null, providers: [
  { provider: "claude", unavailable: true, quota: null, reserved: null },
  { provider: "codex", unavailable: false, quota: { usedPercent: 70, resetMinutes: 48 * 60 }, reserved: 1 }
] };

/** Fills an empty database that already has the schema. Every value comes from the position of the execution and from `now`. */
export function seedRouting(db: Database.Database, { executions, models }: { executions: number; models: number }, now: Date): void {
  const created = new Date(now.getTime() - 61 * dayMs).toISOString();
  const { projectId, kind } = syntheticScope;
  const task = db.prepare(`INSERT INTO tasks (id, project_id, target_directory_id, uses_worktree, title, prompt, priority, status, kind, worktree_path, dispatch_lease, created_at, updated_at)
    VALUES (?, ?, 'pasta-roteamento', 0, ?, 'Pedido sintético.', 'normal', 'completed', ?, NULL, NULL, ?, ?)`);
  const directory = db.prepare("INSERT INTO task_directory_scopes (task_id, directory_id, position) VALUES (?, 'pasta-roteamento', 0)");
  const execution = db.prepare(`INSERT INTO executions (id, task_id, lease_id, provider, status, started_at, finished_at, summary, output, usage_json, prompt, transport, model, session_id)
    VALUES (?, ?, NULL, ?, ?, ?, ?, NULL, NULL, ?, NULL, 'acp', ?, NULL)`);
  const feedback = db.prepare("INSERT INTO execution_feedback (execution_id, rating, updated_at) VALUES (?, ?, ?)");
  db.transaction(() => {
    db.prepare("INSERT INTO projects (id, name, path, isolation, created_at) VALUES (?, 'Projeto sintético', '/sintetico/roteamento', 'direct', ?)").run(projectId, created);
    db.prepare("INSERT INTO project_directories (id, project_id, name, path, position, is_git_repository, created_at) VALUES ('pasta-roteamento', ?, 'Pasta', '/sintetico/roteamento', 0, 0, ?)").run(projectId, created);
    for (let index = 0; index < executions; index += 1) {
      const owner = Math.floor(index / executionsPerTask);
      if (index % executionsPerTask === 0) {
        // One task in ten has another purpose, which must stay out of the comparison.
        task.run(id("tarefa", owner), projectId, `Tarefa sintética ${owner}`, owner % 10 === 9 ? "review" : kind, created, created);
        directory.run(id("tarefa", owner));
      }
      const provider = providers[index % 2]!;
      const started = now.getTime() - dayMs - (index * 7_919_003) % (59 * dayMs);
      const finished = new Date(started + 20_000 + (index * 977) % 90_000).toISOString();
      execution.run(id("execucao", index), id("tarefa", owner), provider, index % 11 === 0 ? "failed" : "completed", new Date(started).toISOString(), finished,
        index % 13 === 0 ? null : JSON.stringify({ total: (provider === "claude" ? 900 : 1_400) + (index * 31) % 700 }), syntheticModel(provider, Math.floor(index / 2) % models));
      if (index % 3 === 0) feedback.run(id("execucao", index), feedbackRatings[(index / 3) % feedbackRatings.length]!, finished);
    }
  })();
}

/** The real executor over adapters that only count who was asked. None starts a process, and a run always fails. */
export function syntheticHost(store: SqliteControlRoomStore, models: number) {
  const asked = { health: 0, verify: 0, catalog: 0, run: 0 };
  const registry = new ProviderRegistry(builtInProviders().map(({ descriptor }) => {
    const { id: provider } = descriptor;
    const announced = Array.from({ length: models }, (_, index) => ({ id: syntheticModel(provider, index), name: `Sintético ${index}` }));
    return { descriptor, adapter: {
      provider, supportedTasks: new Set(taskKinds),
      health: async () => { asked.health += 1; return { provider, available: true, authenticated: true, version: "0", detail: "sintético" }; },
      verify: async () => { asked.verify += 1; return { provider, connected: true, authenticated: true, detail: "sintético", models: announced, defaultModel: null, checkedAt: new Date().toISOString() }; },
      catalog: async () => { asked.catalog += 1; return { runtime: { path: "sintético", version: "0", source: "sintético" }, protocolVersion: 1, settings: [], models: announced, defaultModel: null }; },
      run: async () => { asked.run += 1; throw new Error("Os dados sintéticos não executam modelos."); }
    } };
  }), () => ({ enabled: true, automatic: true, executablePath: null, defaultModel: null }));
  const runner = new Orchestrator(registry);
  // Without a renewal time, so that the scores do not change while the page is checked.
  runner.router.useQuota((provider) => provider === "codex" ? { usedPercent: 35, source: "account", resetAt: null } : null);
  const service = createLocalControlRoomService(store);
  return { asked, service, executor: new ControlRoomTaskExecutor(service, runner, registry) };
}
