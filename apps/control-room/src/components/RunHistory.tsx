import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Activity } from "lucide-react";

import type { ControlRoomClient, ExecutionHistoryPage, LogEntry, Run, Task } from "../services/contracts.js";
import { runStatusLabel } from "../services/labels.js";
import { ExecutionFeedback } from "./ExecutionFeedback.js";

export const historyPageSize = 50;
type History = { items: ExecutionHistoryPage["items"]; nextCursor: number | null };

/**
 * Runs of every project, newest first, one page at a time. The snapshot keeps the state of the
 * listed runs current; until the first page arrives, and with a host that does not offer the
 * paginated route yet, its own runs are shown, also a page at a time.
 */
export function RunHistory({ client, runs, tasks, projectName, latestLog, onOpen }: {
  client: ControlRoomClient;
  runs: Run[];
  tasks: Task[];
  projectName(projectId: string): string;
  latestLog(executionId: string): LogEntry | undefined;
  onOpen(executionId: string): void;
}) {
  const [history, setHistory] = useState<History | null>(null);
  const [supported, setSupported] = useState(Boolean(client.listExecutionHistory));
  const [localLimit, setLocalLimit] = useState(historyPageSize);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const loaded = useRef(0);
  const request = useRef(0);
  const current = useMemo(() => new Map(runs.map((run) => [run.id, run])), [runs]);
  // Changes when a run is created or removed; a new state of a listed run needs no new page.
  const signature = useMemo(() => `${runs.length}:${runs.reduce((newest, run) => run.startedAt && run.startedAt > newest ? run.startedAt : newest, "")}`, [runs]);

  /** Reads pages after `start` until `count` runs are loaded. Only the latest call changes the screen. */
  const load = useCallback(async (start: History, count: number) => {
    if (!client.listExecutionHistory) { setSupported(false); return; }
    const id = ++request.current;
    setLoading(true); setError("");
    try {
      let next = start;
      do {
        const page = await client.listExecutionHistory({ limit: historyPageSize, ...(next.nextCursor === null ? {} : { before: next.nextCursor }) });
        if (id !== request.current) return;
        next = { items: [...next.items, ...page.items], nextCursor: page.nextCursor };
      } while (next.nextCursor !== null && next.items.length < count);
      loaded.current = next.items.length;
      setHistory(next); setSupported(true);
    } catch (reason) {
      if (id !== request.current) return;
      if (reason instanceof Error && "status" in reason && reason.status === 404) { setSupported(false); setHistory(null); }
      else setError(reason instanceof Error ? reason.message : "Não foi possível carregar o histórico.");
    } finally { if (id === request.current) setLoading(false); }
  }, [client]);
  // Reads again as many runs as are on screen, so a new or removed one never leaves a gap.
  const reload = useCallback(() => load({ items: [], nextCursor: null }, loaded.current), [load]);
  useEffect(() => { void reload(); return () => { request.current += 1; }; }, [reload, signature]);

  const entries = history
    ? history.items.map(({ execution, taskTitle, projectId, lastLog }) => ({ run: current.get(execution.id) ?? execution, title: taskTitle, project: projectName(projectId), lastLog }))
    : runs.slice(0, localLimit).map((run) => {
      const task = tasks.find((item) => item.id === run.taskId);
      return { run, title: task?.title ?? "Tarefa indisponível", project: task ? projectName(task.projectId) : "Projeto indisponível", lastLog: null };
    });
  const more = history ? history.nextCursor !== null : !supported && runs.length > localLimit;

  return (
    <>
      <div className="run-grid">
        {entries.map(({ run, title, project, lastLog }) => (
          <article className={`run-card ${run.status === "failed" ? "failed" : ""}`} key={run.id}>
            <div className="run-top">
              <span><Activity size={15} />{run.id}</span>
              <span className="provider-tag">{run.provider ?? "Nenhum provedor"}</span>
            </div>
            <h3>{title}</h3>
            <p>{project}</p>
            <span className={`status ${run.status}`}>{runStatusLabel[run.status]}</span>
            <small>{run.startedAt ? `Iniciada em ${new Date(run.startedAt).toLocaleString("pt-BR", { dateStyle: "short", timeStyle: "short" })}` : "Ainda não iniciada"}</small>
            {run.status === "failed" && <ExecutionFeedback run={run} latestLog={latestLog(run.id) ?? lastLog ?? undefined} />}
            {(run.status === "completed" || run.status === "failed") && <button className={`text-button ${run.status === "failed" ? "danger" : ""}`} onClick={() => onOpen(run.id)}>{run.status === "failed" ? "Ver por que parou" : "Abrir resultado"}</button>}
          </article>
        ))}
      </div>
      {!entries.length && !loading && !error && <div className="empty">Nenhuma rodada ainda.</div>}
      {error && <div className="error" role="alert">Não foi possível carregar o histórico: {error} <button className="text-button" onClick={() => void reload()}>Tentar novamente</button></div>}
      {entries.length > 0 && <div className="panel-footer">
        <span role="status">{loading ? "Carregando rodadas…" : `${entries.length} ${entries.length === 1 ? "rodada exibida" : "rodadas exibidas"}`}</span>
        {more && <button className="secondary" disabled={loading} onClick={() => history ? void load(history, history.items.length + 1) : setLocalLimit((value) => value + historyPageSize)}>Carregar mais</button>}
      </div>}
    </>
  );
}
