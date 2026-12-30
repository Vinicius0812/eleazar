import { afterEach, describe, expect, it, vi } from "vitest";

import { createHttpControlRoomClient, createSseParser } from "./http-client.js";

const frame = (sequence: number, kind: string, payload: Record<string, unknown> = {}) => `id: run-1:${sequence}\nevent: ${kind}\ndata: ${JSON.stringify({ executionId: "run-1", sequence, id: `run-1:${sequence}`, kind, payload, createdAt: "2026-01-01T00:00:00.000Z" })}\n\n`;
function sseResponse(chunks: string[]) {
  const encoder = new TextEncoder();
  return new Response(new ReadableStream({ start(controller) { for (const chunk of chunks) controller.enqueue(encoder.encode(chunk)); controller.close(); } }), { status: 200, headers: { "content-type": "text/event-stream" } });
}

afterEach(() => vi.unstubAllGlobals());

function stubApi(fetch: typeof globalThis.fetch) {
  vi.stubGlobal("fetch", (input: string, init?: RequestInit) => input.endsWith("/host/status")
    ? Promise.resolve(Response.json({ protocolVersion: 1, nodeVersion: "24", instanceId: "test-host", capabilities: ["mutations"], busy: [], automaticBackupHours: 0 }))
    : fetch(input, init));
}

describe("HTTP Control Room client", () => {
  it("addresses only the target scope for purpose defaults and preserves omitted overrides", async () => {
    const defaults = { review: { provider: "auto", model: null } };
    const fetch = vi.fn(async () => Response.json({ global: {}, project: defaults }));
    stubApi(fetch);
    const api = createHttpControlRoomClient("/api/control-room");
    await api.getPurposeDefaults();
    await api.getPurposeDefaults("p/a&x");
    await api.savePurposeDefaults(defaults, "p/a&x");
    await api.savePurposeDefaults({});
    await api.executeTask("t");
    await api.executeTask("t", "auto");
    await api.suggestCommit("t", { provider: "claude", model: "sonnet" });
    const base = "/api/control-room/purpose-defaults";
    const scoped = base + "?projectId=p%2Fa%26x";
    expect(fetch).toHaveBeenNthCalledWith(1, base, expect.anything());
    expect(fetch).toHaveBeenNthCalledWith(2, scoped, expect.anything());
    expect(fetch).toHaveBeenNthCalledWith(3, scoped, expect.objectContaining({ method: "POST", body: JSON.stringify({ defaults }) }));
    expect(fetch).toHaveBeenNthCalledWith(4, base, expect.objectContaining({ body: '{"defaults":{}}' }));
    expect(fetch).toHaveBeenNthCalledWith(5, "/api/control-room/tasks/t/execute", expect.objectContaining({ body: "{}" }));
    expect(fetch).toHaveBeenNthCalledWith(6, "/api/control-room/tasks/t/execute", expect.objectContaining({ body: '{"provider":"auto"}' }));
    expect(fetch).toHaveBeenNthCalledWith(7, "/api/control-room/tasks/t/commit-suggestion", expect.objectContaining({ body: '{"provider":"claude","model":"sonnet"}' }));
  });
  it("lê e grava as configurações de execução somente no escopo pedido", async () => {
    const fetch = vi.fn(async () => Response.json({}));
    stubApi(fetch);
    const api = createHttpControlRoomClient("/api/control-room");
    await api.getExecutionSettings!();
    await api.saveExecutionSettings!({ mode: "restricted", thoughtLevels: { codex: null } }, "p/a&x");
    await api.saveExecutionSettings!(null);
    const base = "/api/control-room/execution-settings";
    expect(fetch).toHaveBeenNthCalledWith(1, base, expect.anything());
    expect(fetch).toHaveBeenNthCalledWith(2, base + "?projectId=p%2Fa%26x",
      expect.objectContaining({ method: "POST", body: '{"settings":{"mode":"restricted","thoughtLevels":{"codex":null}}}' }));
    expect(fetch).toHaveBeenNthCalledWith(3, base, expect.objectContaining({ method: "POST", body: '{"settings":null}' }));
  });
  it.each(["tasks", "projects"] as const)("requests an edit for a selection in %s", async (scope) => {
    const result = { replacement: "Olá", provider: "fake" };
    const fetch = vi.fn().mockResolvedValue(Response.json(result));
    stubApi(fetch);
    const input = { directoryId: "d", path: "src/x.ts", revision: "r", selection: "Oi", instruction: "Teste" };
    await expect(createHttpControlRoomClient("/api/control-room").suggestFileEdit(scope, "a/b", input)).resolves.toEqual(result);
    expect(fetch).toHaveBeenCalledWith(`/api/control-room/${scope}/a%2Fb/edit-suggestion`,
      expect.objectContaining({ method: "POST", body: JSON.stringify(input) }));
  });
  it("posts Git suggestions, previews and confirmations with only the requested data", async () => {
    const fetch = vi.fn(async () => Response.json({ result: "ok" }));
    stubApi(fetch);
    const client = createHttpControlRoomClient("/api/control-room");
    const suggestion = { directoryId: "d", files: ["a b"], context: "texto" };
    const review = { directoryId: "d", kind: "commit" as const, files: ["a b"], title: "teste", body: "" };
    const confirmation = { directoryId: "d", id: "p" };
    await client.suggestProjectCommit("a/b", suggestion);
    await client.previewProjectGit("a/b", review);
    await expect(client.confirmProjectGit("a/b", confirmation)).resolves.toEqual({ result: "ok" });
    for (const [operation, payload] of [["suggest", suggestion], ["preview", review], ["confirm", confirmation]]) {
      expect(fetch).toHaveBeenCalledWith("/api/control-room/projects/a%2Fb/git/" + operation,
        expect.objectContaining({ method: "POST", body: JSON.stringify(payload) }));
    }
  });
  it("asks for one page of the run history and keeps the status of a refusal", async () => {
    const page = { items: [], nextCursor: null };
    const fetch = vi.fn().mockResolvedValueOnce(Response.json(page)).mockResolvedValueOnce(Response.json({ error: "Rota nao encontrada." }, { status: 404 }));
    stubApi(fetch);
    const client = createHttpControlRoomClient("/api/control-room");
    await expect(client.listExecutionHistory!({ limit: 50, before: 71, taskId: "a&b" })).resolves.toEqual(page);
    expect(fetch).toHaveBeenCalledWith("/api/control-room/executions?limit=50&before=71&taskId=a%26b", expect.objectContaining({ cache: "no-store" }));
    await expect(client.listExecutionHistory!({ limit: 50 })).rejects.toMatchObject({ status: 404 });
  });
  it("encodes project and folder in the Git history request", async () => {
    const history = { branch: null, commits: [] };
    const fetch = vi.fn().mockResolvedValue(Response.json(history));
    stubApi(fetch);
    await expect(createHttpControlRoomClient("/api/control-room").getProjectGitHistory("a/b", "x&y")).resolves.toEqual(history);
    expect(fetch.mock.calls[0]?.[0]).toBe("/api/control-room/projects/a%2Fb/git-history?directoryId=x%26y");
  });
  it("sends only the chosen filters to the coordination index", async () => {
    const fetch = vi.fn(async (..._input: unknown[]) => Response.json({ items: [], more: false }));
    stubApi(fetch as unknown as typeof globalThis.fetch);
    const api = createHttpControlRoomClient("/api/control-room");
    await api.listCoordinationIndex!({ state: "active" });
    await api.listCoordinationIndex!({ state: "history", projectId: "a/b", areaId: "x&y", limit: 40 });
    expect(fetch.mock.calls.map(([url]) => url)).toEqual(["/api/control-room/coordinations?state=active",
      "/api/control-room/coordinations?state=history&projectId=a%2Fb&areaId=x%26y&limit=40"]);
  });
  it("encodes the filters of the usage history", async () => {
    const fetch = vi.fn(async (..._input: unknown[]) => Response.json({}));
    stubApi(fetch as unknown as typeof globalThis.fetch);
    await createHttpControlRoomClient("/api/control-room").getUsageHistory!({ period: "7d", projectId: "a/b", model: "x&y", group: "tokens:total", limit: 50 });
    expect(fetch.mock.calls[0]?.[0]).toBe("/api/control-room/usage-history?period=7d&projectId=a%2Fb&model=x%26y&group=tokens%3Atotal&limit=50");
  });
  it("sends only the chosen filters of the consumption center", async () => {
    const fetch = vi.fn(async (..._input: unknown[]) => Response.json({}));
    stubApi(fetch as unknown as typeof globalThis.fetch);
    await createHttpControlRoomClient("/api/control-room").getConsumptionCenter!({ period: "custom", from: "2026-12-01", to: "2026-12-05", model: "x&y", groupBy: "agentId" });
    expect(fetch.mock.calls[0]?.[0]).toBe("/api/control-room/consumption/center?period=custom&from=2026-12-01&to=2026-12-05&model=x%26y&groupBy=agentId");
  });
  it("exports the consumption with the same filters and reports a refusal", async () => {
    const fetch = vi.fn(async (..._input: unknown[]) => new Response("a;b"));
    stubApi(fetch as unknown as typeof globalThis.fetch);
    const api = createHttpControlRoomClient("/api/control-room");
    const file = await api.exportConsumption!({ period: "all", model: "x&y", groupBy: "taskId" }, "csv");
    // The Blob of jsdom has no text(), but its FileReader reads the real content.
    const content = await new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(reader.result);
      reader.onerror = () => reject(reader.error);
      reader.readAsText(file);
    });
    expect(content).toBe("a;b");
    expect(fetch.mock.calls[0]?.[0]).toBe("/api/control-room/consumption/export?period=all&model=x%26y&groupBy=taskId&format=csv");
    fetch.mockResolvedValueOnce(Response.json({ error: "Rota nao encontrada." }, { status: 404 }));
    await expect(api.exportConsumption!({}, "json")).rejects.toMatchObject({ message: "Rota nao encontrada.", status: 404 });
  });
  it("reads the consumption stage and saves only the budgets", async () => {
    const fetch = vi.fn(async (..._input: unknown[]) => Response.json({}));
    stubApi(fetch as unknown as typeof globalThis.fetch);
    const api = createHttpControlRoomClient("/api/control-room");
    await api.getConsumption!();
    await api.saveBudgets!({ alerts: [70, 85], blockPercent: 90, rules: [] });
    expect(fetch.mock.calls.map(([url]) => url)).toEqual(["/api/control-room/consumption", "/api/control-room/consumption/budget"]);
    expect(fetch.mock.calls[1]?.[1]).toMatchObject({ method: "POST", body: '{"budget":{"alerts":[70,85],"blockPercent":90,"rules":[]}}' });
  });
  it("saves prices and real charges apart from the budgets", async () => {
    const fetch = vi.fn(async (..._input: unknown[]) => Response.json({}));
    stubApi(fetch as unknown as typeof globalThis.fetch);
    const api = createHttpControlRoomClient("/api/control-room");
    await api.saveConsumptionPrice!({ provider: "codex", model: "m1", channel: "agent", billing: "subscription", currency: "USD", rates: null, effectiveFrom: null });
    await api.saveConsumptionCharge!({ provider: "codex", billing: "credits", amount: 5, currency: "USD", chargedOn: "2026-12-05" });
    await api.removeConsumptionCharge!(3);
    expect(fetch.mock.calls.map(([url]) => url)).toEqual(["/api/control-room/consumption/prices", "/api/control-room/consumption/charges", "/api/control-room/consumption/charges"]);
    expect(fetch.mock.calls[0]?.[1]).toMatchObject({ method: "POST", body: expect.stringContaining('{"price":{"provider":"codex"') });
    expect(fetch.mock.calls[2]?.[1]).toMatchObject({ method: "POST", body: '{"remove":3}' });
  });
  it("addresses the routing settings, ranking and ratings", async () => {
    const fetch = vi.fn(async (..._input: unknown[]) => Response.json({}));
    stubApi(fetch as unknown as typeof globalThis.fetch);
    const api = createHttpControlRoomClient("/api/control-room");
    await api.getRoutingSettings!();
    await api.saveRoutingSettings!(null, "a/b");
    await api.getRoutingRanking!({ projectId: "a/b", areaId: "x&y", kind: "review" });
    await api.rateExecution!("e/1", "good");
    await api.getRoutingSettings!(undefined, "review");
    await api.saveRoutingSettings!(null, "a/b", "testing");
    await api.simulateRouting!({ projectId: "a/b", kind: "review" }, { prompt: "", settings: null, providers: [] });
    expect(fetch.mock.calls[6]?.[1]).toMatchObject({ method: "POST", body: '{"prompt":"","settings":null,"providers":[]}' });
    expect(fetch.mock.calls.map(([url]) => url)).toEqual(["/api/control-room/routing/settings", "/api/control-room/routing/settings?projectId=a%2Fb",
      "/api/control-room/routing/ranking?projectId=a%2Fb&areaId=x%26y&kind=review", "/api/control-room/executions/e%2F1/feedback",
      "/api/control-room/routing/settings?kind=review", "/api/control-room/routing/settings?projectId=a%2Fb&kind=testing",
      "/api/control-room/routing/simulation?projectId=a%2Fb&kind=review"]);
    expect(fetch.mock.calls[1]?.[1]).toMatchObject({ method: "POST", body: '{"settings":null}' });
    expect(fetch.mock.calls[3]?.[1]).toMatchObject({ method: "POST", body: '{"rating":"good"}' });
  });
  it("keeps Area scope on file, suggestion, Git and PR requests", async () => {
    const fetch = vi.fn(async () => Response.json({}));
    stubApi(fetch);
    const api = createHttpControlRoomClient("/api/control-room");
    await api.getProjectFileRoots("p", "a/b");
    await api.getProjectFile("p", "d", "src/x.ts", "a/b", true);
    await api.saveProjectFile("p", "d", "src/new.ts", { content: "x", revision: null, reviewed: true }, "a/b");
    await api.suggestFileEdit("projects", "p", { directoryId: "d", path: "src/x.ts", revision: "hash", selection: "x", instruction: "Ajustar", reviewed: true }, "a/b");
    await api.previewProjectGit("p", { directoryId: "d", kind: "push" }, "a/b");
    await api.getProjectAreaPullRequest!("p", "d", "a/b");
    expect(fetch).toHaveBeenCalledWith("/api/control-room/projects/p/files/roots?areaId=a%2Fb", expect.anything());
    expect(fetch).toHaveBeenCalledWith("/api/control-room/projects/p/files/content?directoryId=d&path=src%2Fx.ts&areaId=a%2Fb&reviewed=true", expect.anything());
    expect(fetch).toHaveBeenCalledWith("/api/control-room/projects/p/files/content?areaId=a%2Fb",
      expect.objectContaining({ method: "POST", body: JSON.stringify({ directoryId: "d", path: "src/new.ts", content: "x", revision: null, reviewed: true }) }));
    expect(fetch).toHaveBeenCalledWith("/api/control-room/projects/p/edit-suggestion?areaId=a%2Fb", expect.anything());
    expect(fetch).toHaveBeenCalledWith("/api/control-room/projects/p/git/preview?areaId=a%2Fb", expect.anything());
    expect(fetch).toHaveBeenCalledWith("/api/control-room/projects/p/git/pr?areaId=a%2Fb", expect.objectContaining({ body: '{"directoryId":"d"}' }));
  });
  it("explains an outdated local host when the direct publication route is missing", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(JSON.stringify({ error: "Rota nao encontrada." }), { status: 404 })));
    await expect(createHttpControlRoomClient().getDirectPublishing!("task")).rejects.toThrow("API local do Eleazar está desatualizada");
  });
  it("maps the persisted core snapshot and derives only real pending approvals", async () => {
    const fetch = vi.fn().mockResolvedValue(new Response(JSON.stringify({
      projects: [],
      tasks: [{ id: "task-1", projectId: "project-1", targetDirectoryId: "directory-1", directoryIds: ["directory-1", "directory-2"], usesWorktree: false, title: "Review", prompt: "Inspect", priority: "critical", status: "waiting_approval", kind: "review", worktreePath: null, createdAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-01-01T00:00:00.000Z" }],
      executions: [], logs: []
    }), { status: 200 }));
    stubApi(fetch);
    const snapshot = await createHttpControlRoomClient("http://127.0.0.1:4317/api/control-room").getSnapshot();
    expect(snapshot.approvals).toMatchObject([{ taskId: "task-1", action: "Liberar para a fila ou cancelar tarefa" }]);
  });

  it("does not count a leased ACP decision as scope approval, including legacy snapshots without a lease field", async () => {
    const base = { projectId: "p", targetDirectoryId: "d", directoryIds: ["d"], usesWorktree: false, title: "T", prompt: "P", priority: "normal", status: "waiting_approval", kind: "implementation", worktreePath: null, createdAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-01-01T00:00:00.000Z" };
    const run = (taskId: string) => ({ id: `run-${taskId}`, taskId, provider: "codex", status: "running", startedAt: null, finishedAt: null, summary: null });
    const fetch = vi.fn().mockResolvedValue(new Response(JSON.stringify({
      projects: [], logs: [],
      tasks: [{ ...base, id: "acp", dispatchLease: "lease" }, { ...base, id: "legacy-acp" }, { ...base, id: "scope", dispatchLease: null }, { ...base, id: "scope-legacy" }],
      executions: [run("acp"), run("legacy-acp")]
    }), { status: 200 }));
    stubApi(fetch);
    const snapshot = await createHttpControlRoomClient("http://127.0.0.1:4317/api/control-room").getSnapshot();
    expect(snapshot.approvals.map((approval) => approval.taskId)).toEqual(["scope", "scope-legacy"]);
  });

  it("uses the transition API for a local operator decision", async () => {
    const fetch = vi.fn().mockResolvedValue(new Response(JSON.stringify({}), { status: 200 }));
    stubApi(fetch);
    await createHttpControlRoomClient("http://127.0.0.1:4317/api/control-room").decideApproval("task 1", "approve");
    expect(fetch).toHaveBeenCalledWith("http://127.0.0.1:4317/api/control-room/tasks/task%201/transition", expect.objectContaining({ method: "POST", body: expect.stringContaining("queued") }));
  });

  it("reenqueues a failed task through the same guarded transition API", async () => {
    const fetch = vi.fn().mockResolvedValue(new Response(JSON.stringify({}), { status: 200 }));
    stubApi(fetch);
    await createHttpControlRoomClient("http://127.0.0.1:4317/api/control-room").retryTask("task 1");
    expect(fetch).toHaveBeenCalledWith("http://127.0.0.1:4317/api/control-room/tasks/task%201/transition", expect.objectContaining({ method: "POST", body: expect.stringContaining("reenfileirada") }));
  });

  it("starts an explicit provider run through the local execute endpoint", async () => {
    const fetch = vi.fn().mockResolvedValue(new Response(JSON.stringify({ id: "task-1", status: "running" }), { status: 202 }));
    stubApi(fetch);
    await createHttpControlRoomClient("http://127.0.0.1:4317/api/control-room").executeTask("task 1", "codex");
    expect(fetch).toHaveBeenCalledWith("http://127.0.0.1:4317/api/control-room/tasks/task%201/execute", expect.objectContaining({ method: "POST", body: JSON.stringify({ provider: "codex" }) }));
  });

  it("loads a detailed execution only when its result page is opened", async () => {
    const fetch = vi.fn().mockResolvedValue(new Response(JSON.stringify({ execution: { id: "run 1" }, task: {}, project: {}, logs: [], files: [], history: [] }), { status: 200 }));
    stubApi(fetch);
    await createHttpControlRoomClient("http://127.0.0.1:4317/api/control-room").getExecutionDetail("run 1");
    expect(fetch).toHaveBeenCalledWith("http://127.0.0.1:4317/api/control-room/executions/run%201", expect.any(Object));
  });

  it("reads provider capacity through the dedicated local endpoint", async () => {
    const fetch = vi.fn().mockResolvedValue(new Response(JSON.stringify([{ provider: "codex", available: true, authenticated: true, version: "test", detail: "ok", fetchedAt: "2026-01-01T00:00:00.000Z", usage: { source: "codex_account", usedPercent: 20, resetAt: "2026-01-01T01:00:00.000Z", windowDurationMins: 300, totalTokens: null, lifetimeTokens: null, todayTokens: null } }]), { status: 200 }));
    stubApi(fetch);
    const statuses = await createHttpControlRoomClient("http://127.0.0.1:4317/api/control-room").getProviderStatuses(true);
    expect(statuses[0]).toMatchObject({ provider: "codex", usage: { usedPercent: 20 } });
    expect(fetch).toHaveBeenCalledWith("http://127.0.0.1:4317/api/control-room/providers/status?refresh=true", expect.any(Object));
  });

  it("checks and configures a provider through its own local routes", async () => {
    const fetch = vi.fn().mockImplementation(async () => new Response("[]", { status: 200 }));
    stubApi(fetch);
    const controlled = createHttpControlRoomClient("http://127.0.0.1:4317/api/control-room");
    await controlled.verifyProvider("quarto");
    await controlled.updateProvider("quarto", { automatic: false });
    expect(fetch).toHaveBeenNthCalledWith(1, "http://127.0.0.1:4317/api/control-room/providers/quarto/verify", expect.objectContaining({ method: "POST", body: "{}" }));
    expect(fetch).toHaveBeenNthCalledWith(2, "http://127.0.0.1:4317/api/control-room/providers/quarto/settings", expect.objectContaining({ method: "POST", body: JSON.stringify({ automatic: false }) }));
  });

  it("keeps persisted provider failures in the snapshot runs", async () => {
    const fetch = vi.fn().mockResolvedValue(new Response(JSON.stringify({
      projects: [], tasks: [], logs: [],
      executions: [{ id: "run-1", taskId: "task-1", provider: "codex", status: "failed", startedAt: null, finishedAt: null, summary: '{"detail":"Atualize o Codex"}' }]
    }), { status: 200 }));
    stubApi(fetch);
    const snapshot = await createHttpControlRoomClient("http://127.0.0.1:4317/api/control-room").getSnapshot();
    expect(snapshot.runs).toMatchObject([{ id: "run-1", provider: "codex", status: "failed", summary: '{"detail":"Atualize o Codex"}' }]);
  });

  it("parses frames split at any chunk boundary, ignoring comments and malformed data", () => {
    const text = `: connected\n\n${frame(1, "agent_message_chunk", { text: "olá" })}data: {nao json}\n\n${frame(2, "completed")}`.replace(/\n/g, "\r\n");
    const parser = createSseParser();
    const received = [...text].flatMap((character) => parser.push(character));
    expect(received.map((item) => item.id)).toEqual(["run-1:1", "run-1:2"]);
    expect(received[0]?.payload).toEqual({ text: "olá" });
    expect(createSseParser().push(frame(1, "tool_call").slice(0, -1))).toEqual([]);
  });

  it("streams events with Last-Event-ID, reports a terminal close and surfaces HTTP errors", async () => {
    const whole = frame(2, "agent_message_chunk", { text: "x" }) + frame(3, "completed");
    const fetch = vi.fn()
      .mockResolvedValueOnce(sseResponse([whole.slice(0, 20), whole.slice(20)]))
      .mockResolvedValueOnce(sseResponse([": heartbeat\n\n"]))
      .mockResolvedValueOnce(new Response(JSON.stringify({ error: "Execucao nao encontrada." }), { status: 404 }));
    stubApi(fetch);
    const client = createHttpControlRoomClient("http://127.0.0.1:4317/api/control-room");
    const seen: string[] = [];
    const controller = new AbortController();
    expect(await client.streamExecutionEvents("run 1", { afterId: "run 1:1", signal: controller.signal, onEvent: (item) => seen.push(item.id) })).toBe(true);
    expect(seen).toEqual(["run-1:2", "run-1:3"]);
    expect(fetch).toHaveBeenNthCalledWith(1, "http://127.0.0.1:4317/api/control-room/executions/run%201/events", expect.objectContaining({ signal: controller.signal, headers: expect.objectContaining({ "last-event-id": "run 1:1", accept: "text/event-stream" }) }));
    expect(await client.streamExecutionEvents("run-1", { signal: controller.signal, onEvent: () => undefined })).toBe(false);
    await expect(client.streamExecutionEvents("missing", { signal: controller.signal, onEvent: () => undefined })).rejects.toThrow("Execucao nao encontrada.");
  });

  it("sends the chosen model, cancel and permission decisions, and reads the Codex catalog", async () => {
    const fetch = vi.fn().mockResolvedValue(new Response(JSON.stringify({}), { status: 200 }));
    stubApi(fetch);
    const client = createHttpControlRoomClient("http://127.0.0.1:4317/api/control-room");
    await client.executeTask("t1", "codex", { model: "gpt-x" });
    await client.cancelExecution("run 1");
    await client.respondPermission("run 1", "perm/1", "allow");
    await client.getCodexConfig("dir 1");
    expect(fetch).toHaveBeenNthCalledWith(1, expect.stringContaining("/tasks/t1/execute"), expect.objectContaining({ body: JSON.stringify({ provider: "codex", model: "gpt-x" }) }));
    expect(fetch).toHaveBeenNthCalledWith(2, expect.stringContaining("/executions/run%201/cancel"), expect.objectContaining({ method: "POST", body: "{}" }));
    expect(fetch).toHaveBeenNthCalledWith(3, expect.stringContaining("/executions/run%201/permissions/perm%2F1"), expect.objectContaining({ body: JSON.stringify({ optionId: "allow" }) }));
    expect(fetch).toHaveBeenNthCalledWith(4, expect.stringContaining("/providers/codex/config?directoryId=dir%201"), expect.any(Object));
  });

  it("reads the provider-specific catalog while keeping the legacy Codex method on the same route", async () => {
    const config = { directoryId: "dir 1", runtime: { path: "claude", version: "1", source: "path" }, protocolVersion: 1, settings: [], models: [], defaultModel: null, capabilities: { loadSession: true } };
    const fetch = vi.fn().mockImplementation(async () => new Response(JSON.stringify(config), { status: 200 }));
    stubApi(fetch);
    const client = createHttpControlRoomClient("http://127.0.0.1:4317/api/control-room");
    expect(await client.getProviderConfig("claude", "dir 1")).toMatchObject({ capabilities: { loadSession: true } });
    await client.getProviderConfig("codex", "dir 1");
    await client.getCodexConfig("dir 1");
    expect(fetch).toHaveBeenNthCalledWith(1, "http://127.0.0.1:4317/api/control-room/providers/claude/config?directoryId=dir%201", expect.any(Object));
    expect(fetch).toHaveBeenNthCalledWith(2, "http://127.0.0.1:4317/api/control-room/providers/codex/config?directoryId=dir%201", expect.any(Object));
    expect(fetch).toHaveBeenNthCalledWith(3, "http://127.0.0.1:4317/api/control-room/providers/codex/config?directoryId=dir%201", expect.any(Object));
  });

  it("sends directory collections and an explicit task target without importing host contracts", async () => {
    const fetch = vi.fn().mockResolvedValue(new Response(JSON.stringify({ id: "project-1" }), { status: 201 }));
    stubApi(fetch);
    const client = createHttpControlRoomClient("http://127.0.0.1:4317/api/control-room");
    await client.registerProject({ name: "Produto", directories: [{ name: "API", path: "C:\\produto-api" }, { name: "Web", path: "C:\\produto-web" }] });
    await client.createTask({ projectId: "project-1", targetDirectoryId: "directory-web", directoryIds: ["directory-web"], title: "Tela", prompt: "Implemente", priority: "normal" });
    expect(fetch).toHaveBeenNthCalledWith(1, expect.stringContaining("/projects"), expect.objectContaining({ body: expect.stringContaining("directories") }));
    expect(fetch).toHaveBeenNthCalledWith(2, expect.stringContaining("/tasks"), expect.objectContaining({ body: expect.stringContaining("directoryIds") }));
  });
});

it("requires local access and explicit consent for a CLI group turn", async () => {
  vi.stubGlobal("window", { location: new URL("http://127.0.0.1:5173") });
  const fetch = vi.fn(async () => Response.json({ cli: { state: "available", providers: [] } }));
  stubApi(fetch);
  const api = createHttpControlRoomClient("http://127.0.0.1:4317/api/control-room");
  const remote = createHttpControlRoomClient("https://public.example/api/control-room");
  const assignments = [{ provider: "claude" as const, task: "Resuma", model: "haiku" }];
  await expect(remote.getGroupChatOptions!()).resolves.toMatchObject({ cli: { state: "blocked" } });
  await expect(remote.sendGroupCliMessage!("group", "texto", assignments, { confirmExternal: true })).rejects.toThrow(/local direto/);
  await expect(api.sendGroupCliMessage!("group", "texto", assignments, undefined as never)).rejects.toThrow(/Confirme/);
  expect(fetch).toHaveBeenCalledTimes(1);
  await api.sendGroupCliMessage!("group", "texto", assignments, { confirmExternal: true });
  expect(fetch).toHaveBeenLastCalledWith(expect.stringContaining("/conversations/group/messages/group"), expect.objectContaining({
    method: "POST", redirect: "error", body: JSON.stringify({ text: "texto", mode: "cli", confirmExternal: true, assignments })
  }));
});

it("never forwards live assignments to a remote Control Room address", async () => {
  const fetchMock = vi.fn(async () => Response.json({ live: true, demo: false, providers: [] }));
  vi.stubGlobal("fetch", fetchMock);
  try {
    const client = createHttpControlRoomClient("https://public.example/api/control-room");
    await expect(client.getGroupChatOptions!()).resolves.toMatchObject({ live: false });
    await expect(client.sendGroupMessage!("group", "nota", [
      { provider: "claude", task: "A" }, { provider: "codex", task: "B" }
    ], { mode: "live", confirmExternal: true })).rejects.toThrow(/local direto/);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  } finally { vi.unstubAllGlobals(); }
});
