import { afterEach, expect, it, vi } from "vitest";

import type { GoalStreamEvent } from "./goal-client.js";
import { createHttpControlRoomClient } from "./http-client.js";

const base = "/api/control-room";
const requestId = "00000000-0000-4000-8000-000000000001";
afterEach(() => vi.unstubAllGlobals());

function setup(answer: () => Response = () => Response.json({}), capabilities = ["mutations", "goals"]) {
  const fetch = vi.fn(async (_url: string, _init?: RequestInit) => answer());
  vi.stubGlobal("fetch", (url: string, init?: RequestInit) => url.endsWith("/host/status")
    ? Promise.resolve(Response.json({ protocolVersion: 1, nodeVersion: "24", instanceId: "test-host", capabilities, busy: [], automaticBackupHours: 0 })) : fetch(url, init));
  const calls = () => fetch.mock.calls.map(([url, init]) => [init?.method ?? "GET", url.slice(base.length), init?.body ? JSON.parse(String(init.body)) as unknown : null]);
  return { goals: createHttpControlRoomClient(base).goals!, fetch, calls };
}

it("reads goals, plans and executions at the addresses of the host", async () => {
  const { goals, calls } = setup();
  await goals.list();
  await goals.list({ projectId: "p&1", statuses: ["paused", "blocked"], archived: true, limit: 10 });
  await goals.get("a/b");
  await goals.plan("g");
  await goals.planHistory("g");
  await goals.planVersion("g", 2);
  await goals.run("g");
  await goals.answer("g", "t/1");
  await goals.actions("g", { after: 5, limit: 50, decision: "refused" });
  await goals.checkpoints("g", { after: 0 });
  await goals.compatibility();
  expect(calls().map(([method, url]) => `${String(method)} ${String(url)}`)).toEqual([
    "GET /goals", "GET /goals?projectId=p%261&archived=true&limit=10&status=paused&status=blocked", "GET /goals/a%2Fb", "GET /goals/g/plans", "GET /goals/g/plans/history",
    "GET /goals/g/plans/2", "GET /goals/g/execution", "GET /goals/g/execution/answers/t%2F1", "GET /goals/g/execution/actions?after=5&limit=50&decision=refused",
    "GET /goals/g/execution/checkpoints?after=0", "GET /goals/execution/compatibility"
  ]);
});

it("sends each request with the versions and confirmations it received, and nothing else", async () => {
  const { goals, calls } = setup();
  const versions = { expectedRevision: 4, planVersion: 2, definitionVersion: 1 };
  const start = { requestId, ...versions, confirmExternal: true as const };
  const resume = { ...start, confirmResume: true as const };
  await goals.move("g", "planning", 3);
  await goals.decidePlan("g", { ...versions, decision: "rejected", reason: "Falta teste" });
  await goals.start("g", start);
  await goals.resume("g", resume);
  await goals.retry("g", { ...resume, retryAttemptId: "t1" });
  await goals.pause("g");
  await goals.cancelRun("g");
  await goals.decideApproval("g", "a1", { requestId, fingerprint: "f", decision: "deny" });
  await goals.revokeQuotaResume("g");
  expect(calls()).toEqual([
    ["POST", "/goals/g/planning", { expectedRevision: 3 }],
    ["POST", "/goals/g/plans/decision", { ...versions, decision: "rejected", reason: "Falta teste" }],
    ["POST", "/goals/g/execution/start", start],
    ["POST", "/goals/g/execution/resume", resume],
    ["POST", "/goals/g/execution/retry", { ...resume, retryAttemptId: "t1" }],
    ["POST", "/goals/g/execution/pause", {}],
    ["POST", "/goals/g/execution/cancel", {}],
    ["POST", "/goals/g/execution/approvals/a1", { requestId, fingerprint: "f", decision: "deny" }],
    ["POST", "/goals/g/execution/quota-resume/revoke", {}]
  ]);
});

it("keeps the reading, the preview and the approval of a delivery apart", async () => {
  const { goals, calls } = setup();
  await goals.attention();
  await goals.delivery("a/b");
  await goals.deliveryDiff("g", { directoryId: "d", path: "src/a b.ts", scope: "pending" });
  await goals.previewDelivery("g", { directoryId: "d", expectedRevision: 3, kind: "push" });
  await goals.confirmDelivery("g", { previewId: "p", kind: "push", fingerprint: "f", confirm: true });
  expect(calls().map(([method, path]) => `${method} ${path}`)).toEqual(["GET /goals/delivery/attention", "GET /goals/a%2Fb/delivery",
    "GET /goals/g/delivery/diff?directoryId=d&path=src%2Fa+b.ts&scope=pending", "POST /goals/g/delivery/preview", "POST /goals/g/delivery/confirm"]);
});

it("refuses to write to a host without goals and keeps the status of a conflict", async () => {
  const old = setup(undefined, ["mutations"]);
  await expect(old.goals.pause("g")).rejects.toThrow("Operação indisponível");
  expect(old.fetch).not.toHaveBeenCalled();
  const { goals } = setup(() => Response.json({ error: "A meta mudou." }, { status: 409 }));
  await expect(goals.archive("g", 1)).rejects.toMatchObject({ message: "A meta mudou.", status: 409 });
});

it("resumes the events after the last one received", async () => {
  const event = (sequence: number) => ({ id: `g:${sequence}`, sequence, runId: "r", attemptId: null, stepId: null, kind: "run_started", reason: null, at: "2026-12-31T00:00:00.000Z" });
  const text = `: connected\n\nid: g:3\nevent: run_started\ndata: ${JSON.stringify(event(3))}\n\ndata: {"other":true}\n\n`;
  const { goals, fetch } = setup(() => new Response(text, { headers: { "content-type": "text/event-stream" } }));
  const received: GoalStreamEvent[] = [];
  const onOpen = vi.fn();
  await goals.streamEvents("g", { afterId: "g:2", signal: new AbortController().signal, onOpen, onEvent: (item) => received.push(item) });
  expect(received.map(({ id }) => id)).toEqual(["g:3"]);
  expect(onOpen).toHaveBeenCalledOnce();
  expect(fetch).toHaveBeenCalledWith(`${base}/goals/g/execution/events`, expect.objectContaining({ headers: expect.objectContaining({ "last-event-id": "g:2" }) }));
});
