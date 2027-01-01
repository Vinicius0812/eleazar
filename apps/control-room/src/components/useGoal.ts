import { useCallback, useEffect, useRef, useState } from "react";

import type { GoalApprovalView } from "../../../../src/core/goal-approval-types.js";
import type { GoalPlanView } from "../../../../src/core/goal-plan-types.js";
import type { GoalRunView } from "../../../../src/core/goal-run-types.js";
import { isTerminalGoalStatus } from "../../../../src/core/goal-state.js";
import type { GoalDetails } from "../../../../src/core/goal-types.js";
import type { GoalClient, GoalQuotaResume, GoalStreamEvent } from "../services/goal-client.js";
import { goalFailure } from "./goal-labels.js";

export interface GoalFacts { details: GoalDetails; plan: GoalPlanView; run: GoalRunView; approvals: GoalApprovalView[]; quota: GoalQuotaResume | null }

const maxEvents = 200;
const settleMs = 250;
const pollMs = 15_000;
const planningPollMs = 5_000;
const maxRetryMs = 30_000;

/** Everything about one goal. The events only say that something changed: the state always comes from a new reading. */
export function useGoal(api: GoalClient, id: string, revision: number) {
  const [facts, setFacts] = useState<GoalFacts | null>(null);
  const [error, setError] = useState("");
  const [events, setEvents] = useState<GoalStreamEvent[]>([]);
  const [disconnected, setDisconnected] = useState(false);
  const order = useRef(0);

  const reload = useCallback(async () => {
    const turn = ++order.current;
    try {
      const [details, plan, run] = await Promise.all([api.get(id), api.plan(id), api.run(id)]);
      const [approvals, quota] = await Promise.all([
        run.approvals.length ? api.approvals(id) : [],
        run.goal.status === "paused" ? api.quotaResume(id).catch(() => null) : null
      ]);
      if (turn !== order.current) return;
      setFacts({ details, plan, run, approvals: approvals.filter(({ outcome }) => outcome === null), quota });
      setError("");
    } catch (reason) {
      if (turn === order.current) setError(goalFailure(reason));
    }
  }, [api, id]);

  useEffect(() => {
    void reload();
    return () => { order.current += 1; };
  }, [reload, revision]);

  const planning = facts?.plan.planning ?? false;
  const ended = facts ? isTerminalGoalStatus(facts.run.goal.status) && !facts.run.active : false;
  useEffect(() => {
    if (ended) return;
    const timer = window.setInterval(() => { if (document.visibilityState !== "hidden") void reload(); }, planning ? planningPollMs : pollMs);
    return () => window.clearInterval(timer);
  }, [reload, planning, ended]);

  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    let afterId: string | undefined;
    let settle: number | undefined;
    let failures = 0;
    const wait = (ms: number) => new Promise<void>((resolve) => {
      const timer = window.setTimeout(resolve, ms);
      signal.addEventListener("abort", () => { window.clearTimeout(timer); resolve(); }, { once: true });
    });
    const changed = () => {
      window.clearTimeout(settle);
      settle = window.setTimeout(() => void reload(), settleMs);
    };
    void (async () => {
      while (!signal.aborted) {
        try {
          await api.streamEvents(id, {
            afterId, signal,
            onOpen: () => { if (!signal.aborted) setDisconnected(false); },
            onEvent: (event) => {
              if (signal.aborted) return;
              afterId = event.id;
              failures = 0;
              setEvents((known) => known.some((item) => item.id === event.id) ? known : [...known, event].slice(-maxEvents));
              changed();
            }
          });
          if (signal.aborted) return;
          // The host closes the stream when the goal ends, and also when it shuts down.
          const { goal } = await api.get(id);
          if (signal.aborted) return;
          changed();
          if (isTerminalGoalStatus(goal.status)) return;
        } catch (reason) {
          if (signal.aborted) return;
          if (reason instanceof Error && "status" in reason && reason.status === 404) return;
          setDisconnected(true);
        }
        failures += 1;
        await wait(Math.min(maxRetryMs, 1_000 * 2 ** Math.min(failures - 1, 5)));
      }
    })();
    return () => { controller.abort(); window.clearTimeout(settle); };
  }, [api, id, reload]);

  return { facts, error, events, disconnected, reload };
}

/**
 * One id per intention. A click whose answer was lost repeats the same id, so the host never does it twice. Once the
 * host answered, even refusing, the next click is another request.
 */
export function useRequestIds() {
  const ids = useRef(new Map<string, string>());
  return useCallback(async <T,>(key: string, send: (requestId: string) => Promise<T>): Promise<T> => {
    const requestId = ids.current.get(key) ?? crypto.randomUUID();
    ids.current.set(key, requestId);
    try {
      const result = await send(requestId);
      ids.current.delete(key);
      return result;
    } catch (reason) {
      if (reason instanceof Error && "status" in reason) ids.current.delete(key);
      throw reason;
    }
  }, []);
}
