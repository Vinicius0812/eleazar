import type Database from "better-sqlite3";

import { defaultConsumptionSettings } from "../src/core/consumption-budget.js";
import type { PriceRates } from "../src/core/consumption-insights-types.js";
import type { SqliteControlRoomStore } from "../src/persistence/sqlite-control-room-store.js";

export interface CenterDataset { calls: number; /** The calls are spread over this many days before `now`. */ days: number }
/** The only model with a price, so that the cost can be checked by plain SQL. */
export const pricedModel = { provider: "codex", model: "codex-sintetico-0" } as const;
export const pricedRates = { input: 1, output: 2, cacheRead: 0.5, cacheWrite: null } satisfies PriceRates;
/** A name typed to become a formula in a spreadsheet. */
export const formulaName = '=HYPERLINK("http://exemplo.invalid";"abrir")';

const projects = 60;
const callsPerTask = 10;
const dayMs = 86_400_000;
const id = (kind: string, index: number) => `${kind}-${String(index).padStart(6, "0")}`;
const columns = ["id", "origin", "source", "provider", "channel", "model", "project_id", "task_id", "execution_id", "automation_id", "conversation_id", "coordination_id", "state", "at", "started_at",
  "finished_at", "duration_ms", "total_tokens", "input_tokens", "output_tokens", "thinking_tokens", "cache_read_tokens", "cache_write_tokens", "coverage"] as const;

/**
 * Fills an empty database that already has the schema. Every value comes from the position of the call and from `now`:
 * missing totals, refused calls, calls without a date, removed names and failures are all present in a fixed proportion.
 */
export function seedConsumptionCenter(db: Database.Database, { calls, days }: CenterDataset, now: Date): void {
  const created = new Date(now.getTime() - days * dayMs).toISOString();
  const project = db.prepare("INSERT INTO projects (id, name, path, isolation, created_at) VALUES (?, ?, ?, 'direct', ?)");
  const directory = db.prepare("INSERT INTO project_directories (id, project_id, name, path, position, is_git_repository, created_at) VALUES (?, ?, 'Pasta', ?, 0, 0, ?)");
  const task = db.prepare(`INSERT INTO tasks (id, project_id, target_directory_id, uses_worktree, title, prompt, priority, status, kind, worktree_path, dispatch_lease, created_at, updated_at)
    VALUES (?, ?, ?, 0, ?, 'Pedido sintético.', 'normal', ?, 'implementation', NULL, NULL, ?, ?)`);
  const scope = db.prepare("INSERT INTO task_directory_scopes (task_id, directory_id, position) VALUES (?, ?, 0)");
  const call = db.prepare(`INSERT INTO consumption_records (${columns.join(", ")}) VALUES (${columns.map((name) => `@${name}`).join(", ")})`);
  db.transaction(() => {
    for (let index = 0; index < projects; index += 1) {
      project.run(id("projeto", index), index === 0 ? formulaName : `Projeto sintético ${index}`, `/sintetico/${index}`, created);
      directory.run(id("pasta", index), id("projeto", index), `/sintetico/${index}`, created);
    }
    for (let index = 0; index * callsPerTask < calls; index += 1) {
      const owner = index % projects;
      task.run(id("tarefa", index), id("projeto", owner), id("pasta", owner), `Tarefa sintética ${index}`, index % 3 ? "completed" : "failed", created, created);
      scope.run(id("tarefa", index), id("pasta", owner));
    }
    for (let index = 0; index < calls; index += 1) {
      const chat = index % 5 === 4;
      const coordinated = index % 50 === 9;
      const automated = !chat && index % 20 === 3;
      const provider = ["codex", "claude", "antigravity"][index % 3]!;
      const refused = index % 53 === 0;
      const measured = !refused && index % 13 !== 0;
      const count = (value: number, reported = true) => measured && reported ? value : null;
      const [input, output] = [100 + index % 900, 20 + index % 200];
      const cacheRead = count(index % 700, index % 4 !== 0);
      const cacheWrite = count(index % 90, provider === "claude");
      const started = now.getTime() - (index * 7_919_003) % (days * dayMs);
      const duration = 1_000 + index % 60_000;
      const at = index % 211 === 0 ? null : new Date(started).toISOString();
      const state = refused ? "cancelled" : index % 11 === 0 ? "failed" : index % 41 === 0 ? "interrupted" : "completed";
      call.run({
        id: id("chamada", index), origin: coordinated ? "coordination_text" : chat ? "chat" : automated ? "automation" : "task", source: "primary", provider, channel: "agent",
        model: index % 97 === 0 ? null : index % 101 === 0 ? `${provider}-sintetico-com-um-nome-de-modelo-muito-longo-para-testar-a-quebra` : `${provider}-sintetico-${index % 2}`,
        project_id: chat && index % 15 === 4 ? null : id("projeto", Math.floor(index / callsPerTask) % projects), task_id: chat ? null : id("tarefa", Math.floor(index / callsPerTask)),
        execution_id: chat ? null : id("execucao", index), automation_id: automated ? id("automacao", index % 7) : null, conversation_id: chat ? id("conversa", index % 100) : null,
        coordination_id: coordinated ? id("coordenacao", index) : null, state, at, started_at: at, finished_at: at && new Date(started + duration).toISOString(),
        duration_ms: at === null || state === "interrupted" ? null : duration, input_tokens: count(input), output_tokens: count(output), thinking_tokens: count(index % 50, provider === "codex"),
        cache_read_tokens: cacheRead, cache_write_tokens: cacheWrite, total_tokens: count(input + output + (cacheRead ?? 0) + (cacheWrite ?? 0), index % 29 !== 0),
        coverage: refused ? "not_started" : measured ? "reported" : "unavailable"
      });
    }
  })();
}

/** Stage, price, charge and budgets by the store itself. The limits are far above the data, so nothing is refused. */
export function configureConsumptionCenter(store: SqliteControlRoomStore, now: Date): void {
  const limit = 1_000_000_000_000;
  store.consumption.saveSettings({ ...defaultConsumptionSettings(), stage: "history", changedAt: now.toISOString() });
  store.saveBudgetSettings({ alerts: [70, 85], blockPercent: 90, rules: [
    { scope: "global", target: null, period: "monthly", limit }, { scope: "project", target: id("projeto", 0), period: "weekly", limit }] });
  store.saveConsumptionPrice({ ...pricedModel, channel: "agent", billing: "subscription", currency: "USD", rates: { ...pricedRates }, effectiveFrom: "2000-01-01T00:00:00.000Z" }, now);
}
