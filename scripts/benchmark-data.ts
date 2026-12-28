import type Database from "better-sqlite3";

export interface DatasetSize { projects: number; tasks: number; executionsPerTask: number }
export const fullDataset: DatasetSize = { projects: 10, tasks: 1_000, executionsPerTask: 5 };
export const smallDataset: DatasetSize = { projects: 10, tasks: 100, executionsPerTask: 5 };

const logsPerExecution = 2;
const outputChars = 8_000;
const start = Date.UTC(2026, 0, 1);
const at = (minutes: number) => new Date(start + minutes * 60_000).toISOString();
const id = (kind: string, index: number) => `${kind}-${String(index).padStart(6, "0")}`;

/** Text that identifies the data: two results are only comparable when it is the same. */
export const describeDataset = (size: DatasetSize) => `v1: ${size.projects} projetos com 2 pastas, ${size.tasks} tarefas, ${size.tasks * size.executionsPerTask} execuções ` +
  `(${outputChars} caracteres de saída cada), ${size.tasks * size.executionsPerTask * logsPerExecution} logs, ${Math.ceil(size.tasks / 2)} publicações encerradas e 1 pendente`;

/**
 * Fills an empty Control Room database with synthetic records. Every value comes from the position
 * of the record, so the data is identical in any run and in any version since 4712e4c. It writes
 * with plain SQL, using only columns that version already had.
 */
export function seedControlRoom(db: Database.Database, size: DatasetSize): void {
  const project = db.prepare("INSERT INTO projects (id, name, path, isolation, created_at) VALUES (?, ?, ?, 'direct', ?)");
  const directory = db.prepare("INSERT INTO project_directories (id, project_id, name, path, position, is_git_repository, created_at) VALUES (?, ?, ?, ?, ?, 1, ?)");
  const task = db.prepare(`INSERT INTO tasks (id, project_id, target_directory_id, uses_worktree, title, prompt, priority, status, kind, worktree_path, dispatch_lease, created_at, updated_at)
    VALUES (?, ?, ?, 0, ?, ?, 'normal', 'completed', 'implementation', NULL, NULL, ?, ?)`);
  const scope = db.prepare("INSERT INTO task_directory_scopes (task_id, directory_id, position) VALUES (?, ?, ?)");
  const execution = db.prepare(`INSERT INTO executions (id, task_id, lease_id, provider, status, started_at, finished_at, summary, output, usage_json, prompt, transport, model, session_id)
    VALUES (?, ?, NULL, ?, ?, ?, ?, ?, ?, ?, NULL, 'acp', 'modelo-sintetico', ?)`);
  const log = db.prepare("INSERT INTO execution_logs (id, execution_id, level, message, created_at) VALUES (?, ?, ?, ?, ?)");
  const action = db.prepare(`INSERT INTO task_outbound_actions (id, task_id, kind, status, title, body, targets_json, result, requested_by, created_at, decided_at, finished_at)
    VALUES (?, ?, 'commit', ?, 'Publicação sintética', NULL, ?, NULL, 'benchmark', ?, NULL, NULL)`);
  const output = "Resposta sintética. ".repeat(Math.ceil(outputChars / 20)).slice(0, outputChars);
  const folder = (projectIndex: number, position: number) => `${id("project", projectIndex)}-dir-${position}`;

  db.transaction(() => {
    for (let index = 0; index < size.projects; index += 1) {
      project.run(id("project", index), `Projeto ${index}`, `/benchmark/projeto-${index}/a`, at(index));
      for (const position of [0, 1]) directory.run(folder(index, position), id("project", index), `Pasta ${position}`, `/benchmark/projeto-${index}/${position ? "b" : "a"}`, position, at(index));
    }
    for (let index = 0; index < size.tasks; index += 1) {
      const owner = index % size.projects;
      const taskId = id("task", index);
      const created = 1_000 + index * 60;
      task.run(taskId, id("project", owner), folder(owner, 0), `Tarefa ${index}`, `Pedido sintético da tarefa ${index}.`, at(created), at(created + 50));
      scope.run(taskId, folder(owner, 0), 0);
      if (index % 2) scope.run(taskId, folder(owner, 1), 1);
      for (let turn = 0; turn < size.executionsPerTask; turn += 1) {
        const number = index * size.executionsPerTask + turn;
        const executionId = id("execution", number);
        const failed = number % 7 === 0;
        execution.run(executionId, taskId, ["codex", "claude", "antigravity"][number % 3], failed ? "failed" : "completed", at(created + turn * 10), at(created + turn * 10 + 5),
          `Resumo da execução ${number}.`, output, JSON.stringify({ input: 100 + number % 50, output: 20, total: 120 + number % 50 }), id("session", number));
        for (let line = 0; line < logsPerExecution; line += 1) {
          log.run(`${executionId}-log-${line}`, executionId, failed && line ? "error" : "info", `Registro ${line} da execução ${number}.`, at(created + turn * 10 + line));
        }
      }
      if (index % 2 === 0) {
        action.run(id("action", index), taskId, index % 4 ? "rejected" : "completed", JSON.stringify([{ directoryId: folder(owner, 0), directoryName: "Pasta 0", branch: "main", remote: null,
          files: ["src/exemplo.ts"], changedFiles: 1, commitsAhead: 0, direct: { root: `/benchmark/projeto-${owner}/a`, head: "0".repeat(40) } }]), at(created + 55));
      }
    }
    action.run("action-pendente", id("task", 0), "pending", JSON.stringify([{ directoryId: folder(0, 0), directoryName: "Pasta 0", branch: "main", remote: null, files: [],
      changedFiles: 1, commitsAhead: 0, direct: { root: "/benchmark/projeto-0/a", head: "0".repeat(40) } }]), at(1));
  })();
}
