import { useEffect, useState } from "react";

import { isLiveExecution, type ControlRoomClient, type ExecutionDetail, type ExecutionPermission, type Run, type Task } from "../services/contracts.js";

export interface WaitingPermissions { run: Run; task: Task; permissions: ExecutionPermission[]; }

/**
 * An agent permission belongs to a live run; it is not a scope approval and never
 * re-queues a task. A run counts as live only while it is running and its task still
 * holds a dispatch lease (a null lease means the dispatch already ended).
 */
export function liveRuns(runs: Run[], tasks: Task[]): Array<{ run: Run; task: Task }> {
  return runs.flatMap((run) => {
    const task = tasks.find((item) => item.id === run.taskId);
    return task && isLiveExecution(task, run) ? [{ run, task }] : [];
  });
}

/**
 * Pending agent permissions of every live run, polled while there are live runs, so they can be
 * answered where the operator already is ("Precisa de você", the chat cards).
 * `version` forces a re-read right after the operator answered one.
 */
export function usePendingPermissions(client: ControlRoomClient, runs: Run[], tasks: Task[], intervalMs = 3_000, version = 0): { waiting: WaitingPermissions[]; error: string } {
  const live = liveRuns(runs, tasks);
  const key = live.map(({ run }) => run.id).join("|");
  const [waiting, setWaiting] = useState<WaitingPermissions[]>([]);
  const [error, setError] = useState("");
  useEffect(() => {
    let alive = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const current = key ? live : [];
    async function poll() {
      const results = await Promise.allSettled(current.map(({ run }) => client.getExecutionDetail(run.id)));
      if (!alive) return;
      const next: WaitingPermissions[] = [];
      let failed = false;
      results.forEach((result, index) => {
        if (result.status === "rejected") { failed = true; return; }
        const detail: ExecutionDetail = result.value;
        const permissions = (detail.permissions ?? []).filter((permission) => permission.status === "pending");
        const entry = current[index];
        if (permissions.length && entry) next.push({ run: entry.run, task: detail.task, permissions });
      });
      setWaiting(next);
      setError(failed ? "Não foi possível consultar todas as rodadas em andamento." : "");
      if (current.length) timer = setTimeout(() => void poll(), intervalMs);
    }
    if (current.length) void poll(); else { setWaiting([]); setError(""); }
    return () => { alive = false; if (timer) clearTimeout(timer); };
    // `live` is derived from `key`; polling restarts only when the set of live runs changes.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [client, key, intervalMs, version]);
  return { waiting, error };
}
