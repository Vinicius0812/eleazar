import { useCallback, useEffect, useRef, useState } from "react";

import { SessionLog, type SessionView } from "./session-log.js";
import { type ControlRoomClient, type ExecutionDetail, type ExecutionEvent, type ExecutionPermission } from "../services/contracts.js";

export type ConnectionState = "loading" | "connecting" | "live" | "reconnecting" | "closed" | "error";
export interface ExecutionSessionState {
  detail: ExecutionDetail | null;
  view: SessionView;
  permissions: ExecutionPermission[];
  connection: ConnectionState;
  error: string;
  actionError: string;
  pendingAction: boolean;
  respond(permissionId: string, optionId: string): Promise<void>;
  cancel(): Promise<void>;
  retry(): void;
}

const maxConsecutiveFailures = 8;
const defaultRetryDelay = (attempt: number) => Math.min(1_000 * attempt, 5_000);
const activeStatuses = new Set(["planned", "running"]);
const reason = (error: unknown) => error instanceof Error ? error.message : "Falha inesperada.";

export function useExecutionSession(client: ControlRoomClient, executionId: string, onChanged?: () => void, retryDelayMs: (attempt: number) => number = defaultRetryDelay): ExecutionSessionState {
  const [detail, setDetail] = useState<ExecutionDetail | null>(null);
  // The log accumulates outside React; a new version asks for its next view. All the events of one
  // network read share a render, whatever their number.
  const [log, setLog] = useState(() => new SessionLog());
  const [, setVersion] = useState(0);
  const [permissions, setPermissions] = useState<ExecutionPermission[]>([]);
  const [connection, setConnection] = useState<ConnectionState>("loading");
  const [error, setError] = useState("");
  const [actionError, setActionError] = useState("");
  const [pendingAction, setPendingAction] = useState(false);
  const [attemptKey, setAttemptKey] = useState(0);
  const changed = useRef(onChanged);
  changed.current = onChanged;
  const delay = useRef(retryDelayMs);
  delay.current = retryDelayMs;
  const activeSession = useRef<object | null>(null);
  const refreshRef =useRef<() => Promise<ExecutionDetail | null>>(async () => null);

  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    const seen = new SessionLog();
    activeSession.current = {};
    setDetail(null); setLog(seen); setPermissions([]); setError(""); setActionError(""); setPendingAction(false); setConnection("loading");

    const absorb = (incoming: ExecutionEvent[]) => {
      if (seen.absorb(incoming)) setVersion((value) => value + 1);
    };
    const refresh = async (): Promise<ExecutionDetail | null> => {
      const next = await client.getExecutionDetail(executionId);
      if (signal.aborted) return null;
      setDetail(next);
      setPermissions(next.permissions ?? []);
      absorb(next.events ?? []);
      return next;
    };
    refreshRef.current = refresh;
    const wait = (ms: number) => new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, ms);
      signal.addEventListener("abort", () => { clearTimeout(timer); resolve(); }, { once: true });
    });
    const finish = async () => {
      try { await refresh(); } catch { /* The stream result is already persisted; a later manual refresh recovers it. */ }
      if (signal.aborted) return;
      setConnection("closed");
      changed.current?.();
    };

    async function run() {
      let initial: ExecutionDetail | null;
      try { initial = await refresh(); } catch (failure) { if (!signal.aborted) { setError(reason(failure)); setConnection("error"); } return; }
      if (!initial) return;
      const settled = (item: ExecutionDetail) => seen.settled || !activeStatuses.has(item.execution.status);
      if (settled(initial)) { setConnection("closed"); return; }
      let failures = 0;
      while (!signal.aborted) {
        setConnection(failures ? "reconnecting" : "connecting");
        try {
          const terminal = await client.streamExecutionEvents(executionId, {
            afterId: seen.lastId, signal,
            onEvent: (event) => {
              if (signal.aborted) return;
              failures = 0; setError(""); setConnection("live");
              absorb([event]);
              if (event.kind.startsWith("permission_")) void refresh().catch(() => undefined);
              // The preparation ended: the host screen also has to leave "Planejada".
              if (event.kind === "started" || event.kind === "provider_fallback") void refresh().then(() => { if (!signal.aborted) changed.current?.(); }, () => undefined);
            }
          });
          if (signal.aborted) return;
          if (terminal) { await finish(); return; }
          const current = await refresh();
          if (!current) return;
          if (settled(current)) { await finish(); return; }
        } catch (failure) {
          if (signal.aborted) return;
          setError(reason(failure));
        }
        failures += 1;
        if (failures >= maxConsecutiveFailures) { setConnection("error"); return; }
        setConnection("reconnecting");
        await wait(delay.current(failures));
      }
    }
    void run();
    return () => { controller.abort(); activeSession.current = null; refreshRef.current = async () => null; };
  }, [client, executionId, attemptKey]);

  // Respond/cancel results belong to the session that started them: if the execution or the
  // route changed while the request was in flight, the outcome must not touch the new screen.
  const act = useCallback(async (operation: () => Promise<void>) => {
    const session = activeSession.current;
    const stale = () => session === null || session !== activeSession.current;
    setPendingAction(true); setActionError("");
    try {
      await operation();
      if (stale()) return;
      await refreshRef.current().catch(() => undefined);
      if (!stale()) changed.current?.();
    } catch (failure) {
      if (stale()) return;
      setActionError(reason(failure));
      await refreshRef.current().catch(() => undefined);
    } finally { if (!stale()) setPendingAction(false); }
  }, []);

  return {
    detail, view: log.view(), permissions, connection, error, actionError, pendingAction,
    respond: (permissionId, optionId) => act(() => client.respondPermission(executionId, permissionId, optionId)),
    cancel: () => act(() => client.cancelExecution(executionId)),
    retry: () => setAttemptKey((value) => value + 1)
  };
}
