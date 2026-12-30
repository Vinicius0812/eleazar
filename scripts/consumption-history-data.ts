import type Database from "better-sqlite3";

export interface ConversationSize { answers: number; coordinations: number }
/** Calls created by each coordination: planning, two texts, one review and the consolidation. */
export const callsPerCoordination = 5;

const at = (minutes: number) => new Date(Date.UTC(2026, 0, 1) + minutes * 60_000).toISOString();

/** Synthetic answers and coordinations, identical in every run. The projects of `seedControlRoom` must already exist. */
export function seedConversations(db: Database.Database, { answers, coordinations }: ConversationSize): void {
  const answer = db.prepare(`INSERT INTO conversation_messages (id, conversation_id, role, mode, kind, content, status, error, created_at, updated_at, model, provider, usage_json)
    VALUES (?, 'conversa', 'assistant', 'chat', 'text', 'Resposta sintética.', ?, NULL, ?, ?, 'modelo-sintetico', ?, ?)`);
  const coordination = db.prepare("INSERT INTO coordinations (id, conversation_id, revision, status, data_json, created_at) VALUES (?, 'conversa', 1, 'finished', ?, ?)");
  const run = db.prepare("INSERT INTO coordination_runs (id, coordination_id, revision, data_json) VALUES (?, ?, 1, ?)");
  const participant = { provider: "claude", model: "modelo-sintetico" };
  db.transaction(() => {
    db.prepare("INSERT INTO conversations (id, title, project_id, created_at, updated_at) VALUES ('conversa', 'Conversa sintética', 'project-000000', ?, ?)").run(at(0), at(0));
    for (let index = 0; index < answers; index += 1) {
      // One in five answers has no figures, and one in seven ended with a failure.
      answer.run(`resposta-${index}`, index % 7 ? "done" : "failed", at(index), at(index + 1), ["claude", "codex-api", "claude-cli"][index % 3], index % 5 ? JSON.stringify({ input: 10, total: 10 + index % 90 }) : null);
    }
    for (let index = 0; index < coordinations; index += 1) {
      const turn = { status: "done", startedAt: at(index), finishedAt: at(index + 2), usage: { total: 50 } };
      const subtasks = ["a", "b"].map((id) => ({ id, title: "Subtarefa", objective: "", scope: "", criteria: [], dependsOn: [], participant }));
      const plan = { coordinator: participant, subtasks };
      coordination.run(`coordenacao-${index}`, JSON.stringify({ id: `coordenacao-${index}`, plan, planning: { ...turn, participant } }), at(index));
      run.run(`rodada-${index}`, `coordenacao-${index}`, JSON.stringify({ id: `rodada-${index}`, coordinationId: `coordenacao-${index}`, revision: 1, plan, status: "done", report: null,
        startedAt: at(index), finishedAt: at(index + 2), consolidation: { ...turn, participant },
        results: subtasks.map(({ id }) => ({ subtaskId: id, content: "Resposta sintética.", error: null, ...turn, ...(id === "a" ? { review: { ...turn, reviewer: participant, patch: "" } } : {}) })) }));
    }
  })();
}
