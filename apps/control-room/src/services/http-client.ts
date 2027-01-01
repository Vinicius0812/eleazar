import { controlRoomInstanceHeader, controlRoomProtocolHeader, controlRoomProtocolVersion, type ControlRoomHostInfo } from "../../../../src/core/control-room-host.js";
import type { CommitSuggestion, GitPreview, HostConnection, ProjectGitHistory } from "./contracts.js";
import { createGoalClient, isGoalStreamEvent, type GoalStreamEvent, type GoalStreamOptions } from "./goal-client.js";
import { isLiveExecution, terminalEventKinds, type Approval, type AcpProvider, type CodexConfig, type ProviderConfig, type ExecuteOptions, type EventStreamOptions, type ExecutionEvent, type ControlRoomClient, type ExecutionLimits, type OutboundActionInput, type TaskOutboundAction, type TaskPullRequest, type PullRequestRefresh, type ExplorerRoot, type ExplorerListing, type ExplorerChanges, type ExplorerFile, type ExplorerSearch, type ComparisonStart, type TaskTemplate, type Skill, type AgentProfile, type CatalogImportPreview, type CatalogImportResult, type TerminalEvent, type TerminalSession, ControlRoomSnapshot, CreateTaskInput, ExecutionDetail, ExecutionProvider, Project, ProviderStatus, RegisterProjectInput, Run, Task } from "./contracts.js";

// VITE_CONTROL_ROOM_API points a second copy of the interface at another local host, such as a test database.
const apiBase = (import.meta as { env?: Record<string, string | undefined> }).env?.VITE_CONTROL_ROOM_API ?? "http://127.0.0.1:4317/api/control-room";
type ApiSnapshot = { projects: Project[]; tasks: Task[]; executions: Run[]; logs: ControlRoomSnapshot["logs"]; actions?: TaskOutboundAction[]; pullRequests?: TaskPullRequest[]; };

function explorerQuery(directoryId: string, path?: string): string {
  const query = new URLSearchParams({ directoryId });
  if (path !== undefined) query.set("path", path);
  return query.toString();
}

export function createHttpControlRoomClient(baseUrl = apiBase): ControlRoomClient {
  let host: Promise<HostConnection> | undefined;
  function checkHost() {
    host = (async (): Promise<HostConnection> => {
      try {
        const response = await fetch(`${baseUrl}/host/status`, { cache: "no-store", signal: AbortSignal.timeout(3_000) });
        if (response.status === 404) return { state: "legacy" };
        if (!response.ok) return { state: "unreachable" };
        const info = await response.json().catch(() => null) as Partial<ControlRoomHostInfo> | null;
        if (!info || info.protocolVersion !== controlRoomProtocolVersion || typeof info.instanceId !== "string" ||
            typeof info.nodeVersion !== "string" || !Array.isArray(info.capabilities) || !info.capabilities.every((item) => typeof item === "string") ||
            !Array.isArray(info.busy) || !info.busy.every((item) => typeof item === "string") || typeof info.automaticBackupHours !== "number") {
          return typeof info?.protocolVersion === "number" ? { state: "incompatible", serverVersion: info.protocolVersion } : { state: "incompatible" };
        }
        return { state: "ready", info: info as ControlRoomHostInfo };
      } catch { return { state: "unreachable" }; }
    })();
    return host;
  }
  async function request<T>(path: string, init?: RequestInit, capability = "mutations"): Promise<T> {
    const headers = new Headers(init?.headers);
    headers.set("content-type", "application/json");
    if (init?.method && init.method !== "GET" && init.method !== "HEAD") {
      const connection = await (host ?? checkHost());
      if (connection.state !== "ready" || !connection.info.capabilities.includes(capability)) {
        throw new Error("Operação indisponível. Consulte o diagnóstico do servidor local em Configurações.");
      }
      headers.set(controlRoomProtocolHeader, String(controlRoomProtocolVersion));
      headers.set(controlRoomInstanceHeader, connection.info.instanceId);
    }
    const response = await fetch(`${baseUrl}${path}`, { ...init, headers });
    const body: unknown = await response.json().catch(() => ({}));
    if (!response.ok) throw Object.assign(new Error(errorMessage(body, response.status)), { status: response.status });
    return body as T;
  }
  const liveGroupIsLocal = () => {
    if (typeof window === "undefined" || !/^http:\/\/(?:127\.0\.0\.1|localhost):(?:5173|4173)$/.test(window.location.origin)) return false;
    try {
      const target = new URL(baseUrl);
      return target.protocol === "http:" && target.hostname === window.location.hostname &&
        Boolean(target.port) && !target.username && !target.password && target.pathname === "/api/control-room" && !target.search && !target.hash;
    } catch { return false; }
  };
  const conversation = (id: string) => `/conversations/${encodeURIComponent(id)}`;
  const memories = (projectId: string) => `/projects/${encodeURIComponent(projectId)}/memories`;
  const coordinate = async <T = import("./contracts.js").CoordinationView>(id: string, path: string, input: object, direct = true) => {
    if (direct && !liveGroupIsLocal()) throw new Error("Use o Control Room local direto para coordenar modelos.");
    return request<T>(`${conversation(id)}/coordinations${path}`,
      { method: "POST", redirect: "error", body: JSON.stringify(input) }, "coordination");
  };
  const scopeQuery = (projectId?: string, areaId?: string) => projectId ? "?projectId=" + encodeURIComponent(projectId) + (areaId ? "&areaId=" + encodeURIComponent(areaId) : "") : "";
  const filterQuery = (filter: object) => new URLSearchParams(Object.entries(filter).map(([name, value]) => [name, String(value)]));
  const routingScope = (projectId?: string, kind?: string) => projectId || kind ? `?${filterQuery({ ...(projectId ? { projectId } : {}), ...(kind ? { kind } : {}) })}` : "";
  const areaQuery = (areaId?: string) => areaId ? "?areaId=" + encodeURIComponent(areaId) : "";
  const inArea = (query: string, areaId?: string) => query + (areaId ? "&areaId=" + encodeURIComponent(areaId) : "");
  const purposeDefaults = (projectId?: string) => "/purpose-defaults" + scopeQuery(projectId);
  const areas = (id: string) => `/projects/${encodeURIComponent(id)}/areas`;
  const git = <T>(id: string, operation: "suggest" | "preview" | "confirm", input: object, areaId?: string) =>
    request<T>(`/projects/${encodeURIComponent(id)}/git/${operation}${areaQuery(areaId)}`, { method: "POST", body: JSON.stringify(input) });
  const automation = (id: string) => `/automations/${encodeURIComponent(id)}`;
  const automate = <T = import("./contracts.js").AutomationView>(path: string, input: object = {}) =>
    request<T>(path, { method: "POST", body: JSON.stringify(input) }, "automations");
  const area = (scope: import("./contracts.js").AreaScope) => `${areas(scope.projectId)}/${encodeURIComponent(scope.areaId)}`;
  async function streamGoal(path: string, options: GoalStreamOptions): Promise<void> {
    const headers: Record<string, string> = { accept: "text/event-stream" };
    if (options.afterId) headers["last-event-id"] = options.afterId;
    const response = await fetch(`${baseUrl}${path}`, { headers, signal: options.signal });
    if (!response.ok) throw Object.assign(new Error(errorMessage(await response.json().catch(() => ({})), response.status)), { status: response.status });
    if (!response.body) throw new Error("A API local não retornou um fluxo de eventos.");
    options.onOpen?.();
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    const parser = createSseParser<GoalStreamEvent>(isGoalStreamEvent);
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        for (const event of parser.push(decoder.decode(value, { stream: true }))) options.onEvent(event);
      }
    } finally {
      await reader.cancel().catch(() => undefined);
    }
  }
  return {
    goals: createGoalClient({ request, stream: streamGoal }),
    checkHost,
    async restartHost() { await request("/host/restart", { method: "POST", body: "{}" }, "restart"); },
    pickPath(options) { return request("/host/pick-path", { method: "POST", body: JSON.stringify(options) }); },
    backupHost() { return request("/host/backup", { method: "POST", body: "{}" }, "backup"); },
    listConversations(scope) { return request<import("./contracts.js").Conversation[]>(scope
      ? `/conversations?${new URLSearchParams({ projectId: scope.projectId, areaId: scope.areaId })}` : "/conversations"); },
    listProjectAreas(projectId) { return request(areas(projectId)); },
    createProjectArea(projectId, input) { return request(areas(projectId), { method: "POST", body: JSON.stringify(input) }); },
    listProjectAreaStatus(projectId) { return request(`${areas(projectId)}-status`, { cache: "no-store" }); },
    relinkProjectArea(scope, input) { return request(`${area(scope)}/relink`, { method: "POST", body: JSON.stringify(input) }); },
    archiveProjectArea(scope) { return request(`${area(scope)}/archive`, { method: "POST", body: "{}" }); },
    listAreaFiles(scope, path = "", query) {
      const params = new URLSearchParams({ path });
      if (query) params.set("q", query);
      return request(`${area(scope)}/files?${params}`);
    },
    previewBrainContext(scope, references) { return request(`${area(scope)}/brain-preview`, { method: "POST", body: JSON.stringify({ references }), cache: "no-store" }); },
    getAreaTasks(scope) { return request(`${area(scope)}/tasks`, { cache: "no-store" }); },
    getAreaFileDiff(taskId, executionId, fileId) {
      return request(`/tasks/${encodeURIComponent(taskId)}/area-review/${encodeURIComponent(executionId)}/${encodeURIComponent(fileId)}`, { cache: "no-store" });
    },
    createConversation(input = {}) { return request<import("./contracts.js").Conversation>("/conversations", { method: "POST", body: JSON.stringify(input) }); },
    getConversationSpaceSettings(space, discover) { return request(`/conversation-spaces/settings?space=${space}&discover=${discover}`); },
    saveConversationSpaceSettings(space, input) { return request(`/conversation-spaces/${space}/settings`, { method: "POST", body: JSON.stringify(input) }); },
    getConversation(id) { return request<import("./contracts.js").ConversationDetail>(conversation(id)); },
    sendConversationMessage(id, text, mode, context) {
      const pending = request<Awaited<ReturnType<ControlRoomClient["sendConversationMessage"]>>>(`${conversation(id)}/messages${context ? "/context" : ""}`, { method: "POST", body: JSON.stringify({ text, mode, ...context }) });
      return context ? pending.catch((error: unknown) => {
        if (error instanceof Error && "status" in error && error.status === 404 && /Rota nao encontrada/u.test(error.message)) {
          throw new Error("O servidor local ainda está na versão anterior. Reinicie o Control Room quando não houver tarefas em andamento e tente novamente.");
        }
        throw error;
      }) : pending;
    },
    conversationImageUrl(id, imageId) { return `${baseUrl}${conversation(id)}/images/${encodeURIComponent(imageId)}`; },
    async getGroupChatOptions() {
      const options = await request<import("./contracts.js").GroupChatOptions>("/conversation-spaces/group-chat");
      if (liveGroupIsLocal()) return options;
      return { ...options, live: false, ...(options.cli ? { cli: { state: "blocked" as const,
        providers: options.cli.providers.map(({ id, label }) => ({ id, label, available: false, reason: "Use o Control Room local direto." })) } } : {}) };
    },
    async sendGroupMessage(id, text, assignments, confirmation) {
      if (confirmation && !liveGroupIsLocal()) throw new Error("Use o Control Room local direto para enviar às APIs.");
      await request(`${conversation(id)}/messages/group`, { method: "POST", redirect: "error",
        body: JSON.stringify({ text, assignments, ...(confirmation ?? { mode: "demo" }) }) });
    },
    async sendGroupCliMessage(id, text, assignments, confirmation) {
      if (confirmation?.confirmExternal !== true) throw new Error("Confirme o envio aos CLIs.");
      if (!liveGroupIsLocal()) throw new Error("Use o Control Room local direto para enviar aos CLIs.");
      await request(`${conversation(id)}/messages/group`, { method: "POST", redirect: "error",
        body: JSON.stringify({ text, mode: "cli", confirmExternal: true, assignments }) });
    },
    listCoordinationIndex({ state, projectId, areaId, limit }) {
      const query = new URLSearchParams({ state });
      if (projectId) query.set("projectId", projectId);
      if (areaId) query.set("areaId", areaId);
      if (limit !== undefined) query.set("limit", String(limit));
      return request(`/coordinations?${query}`, { cache: "no-store" });
    },
    listAutomations() { return request("/automations", { cache: "no-store" }); },
    createAutomation(input) { return automate("/automations", input); },
    updateAutomation(id, revision, changes) { return automate(automation(id), { ...changes, revision }); },
    activateAutomation(id) { return automate(`${automation(id)}/activate`); },
    pauseAutomation(id) { return automate(`${automation(id)}/pause`); },
    runAutomation(id) { return automate<import("./contracts.js").AutomationRun>(`${automation(id)}/run`); },
    listAutomationRuns(id, page = {}) { return request(`${automation(id)}/runs?${filterQuery(page)}`, { cache: "no-store" }); },
    getUsageHistory(filter) {
      return request(`/usage-history?${filterQuery(filter)}`, { cache: "no-store" });
    },
    getConsumption() { return request("/consumption", { cache: "no-store" }); },
    getConsumptionCenter(filter) { return request(`/consumption/center?${filterQuery(filter)}`, { cache: "no-store" }); },
    async exportConsumption(filter, format) {
      const response = await fetch(`${baseUrl}/consumption/export?${filterQuery({ ...filter, format })}`, { cache: "no-store" });
      if (!response.ok) throw Object.assign(new Error(errorMessage(await response.json().catch(() => ({})), response.status)), { status: response.status });
      return response.blob();
    },
    saveBudgets(budget) { return request("/consumption/budget", { method: "POST", body: JSON.stringify({ budget }) }); },
    saveConsumptionPrice(price) { return request("/consumption/prices", { method: "POST", body: JSON.stringify({ price }) }); },
    saveConsumptionCharge(charge) { return request("/consumption/charges", { method: "POST", body: JSON.stringify({ charge }) }); },
    removeConsumptionCharge(id) { return request("/consumption/charges", { method: "POST", body: JSON.stringify({ remove: id }) }); },
    getRoutingSettings(projectId, kind) { return request("/routing/settings" + routingScope(projectId, kind), { cache: "no-store" }); },
    saveRoutingSettings(settings, projectId, kind) { return request("/routing/settings" + routingScope(projectId, kind), { method: "POST", body: JSON.stringify({ settings }) }); },
    getRoutingRanking(filter) { return request(`/routing/ranking?${filterQuery(filter)}`, { cache: "no-store" }); },
    simulateRouting(filter, input) { return request(`/routing/simulation?${filterQuery(filter)}`, { method: "POST", cache: "no-store", body: JSON.stringify(input) }); },
    listRoutingDecisions(filter) { return request(`/routing/decisions?${filterQuery(filter)}`, { cache: "no-store" }); },
    rateExecution(executionId, rating) { return request(`/executions/${encodeURIComponent(executionId)}/feedback`, { method: "POST", body: JSON.stringify({ rating }) }); },
    listCoordinations(id) { return request(`${conversation(id)}/coordinations`, { cache: "no-store" }); },
    createCoordination(id, input) { return coordinate(id, "", input); },
    saveCoordinationPlan(id, coordinationId, input) { return coordinate(id, `/${encodeURIComponent(coordinationId)}/plan`, input); },
    approveCoordination(id, coordinationId, input) { return coordinate(id, `/${encodeURIComponent(coordinationId)}/approve`, input); },
    cancelCoordination(id, coordinationId, subtaskId) {
      return coordinate(id, `/${encodeURIComponent(coordinationId)}/cancel`, { subtaskId }, false);
    },
    decideCoordination(id, coordinationId, input) { return coordinate(id, `/${encodeURIComponent(coordinationId)}/decision`, input); },
    listAreaReviews(projectId, areaId) { return request(`${area({ projectId, areaId })}/reviews`, { cache: "no-store" }); },
    suggestMemories(id, coordinationId, runId) {
      return coordinate<import("./contracts.js").MemorySuggestionResult>(id, `/${encodeURIComponent(coordinationId)}/memories`, { runId });
    },
    listProjectMemories(projectId) { return request(memories(projectId), { cache: "no-store" }); },
    listUsableMemories(projectId, areaId) { return request(`${memories(projectId)}?usable=true${areaId ? "&areaId=" + encodeURIComponent(areaId) : ""}`, { cache: "no-store" }); },
    getProjectMemoryHistory(projectId, memoryId) { return request(`${memories(projectId)}/${encodeURIComponent(memoryId)}`, { cache: "no-store" }); },
    async saveProjectMemory(projectId, memoryId, input) {
      if (!liveGroupIsLocal()) throw new Error("Use o Control Room local direto para revisar memórias.");
      return request<import("./contracts.js").ProjectMemoryView>(`${memories(projectId)}/${encodeURIComponent(memoryId)}`, { method: "POST", redirect: "error", body: JSON.stringify(input) });
    },
    async cancelConversation(id, messageId) {
      await request<unknown>(`${conversation(id)}/cancel`, { method: "POST", body: JSON.stringify({ messageId }) });
    },
    async deleteConversation(id) { await request<unknown>(`${conversation(id)}/delete`, { method: "POST", body: "{}" }); },
    redirectConversation(id, messageId) { return request(`${conversation(id)}/messages/${encodeURIComponent(messageId)}/redirect`, { method: "POST", body: "{}" }); },
    executeProposal(id, proposalId, options = {}) { return request(`${conversation(id)}/proposals/${encodeURIComponent(proposalId)}/execute`, { method: "POST", body: JSON.stringify(options) }); },
    dismissProposal(id, proposalId) { return request(`${conversation(id)}/proposals/${encodeURIComponent(proposalId)}/dismiss`, { method: "POST", body: "{}" }); },
    linkProposal(id, proposalId, taskId) { return request(`${conversation(id)}/proposals/${encodeURIComponent(proposalId)}/link`, { method: "POST", body: JSON.stringify({ taskId }) }); },
    async streamConversationEvents(id, options) {
      const headers: Record<string, string> = { accept: "text/event-stream" };
      if (options.afterId) headers["last-event-id"] = options.afterId;
      const response = await fetch(`${baseUrl}${conversation(id)}/events`, { headers, signal: options.signal });
      if (!response.ok) throw new Error(errorMessage(await response.json().catch(() => ({})), response.status));
      if (!response.body) throw new Error("A API local nao retornou um fluxo de eventos.");
      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      const parser = createSseParser<import("./contracts.js").ConversationEvent>(isConversationEvent);
      try {
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          for (const event of parser.push(decoder.decode(value, { stream: true }))) options.onEvent(event);
        }
      } finally {
        await reader.cancel().catch(() => undefined);
      }
    },
    suggestCommit(taskId: string, choice = {}) {
      return request<import("./contracts.js").CommitSuggestion>(`/tasks/${encodeURIComponent(taskId)}/commit-suggestion`, { method: "POST", body: JSON.stringify(choice) });
    },
    getAutonomy(projectId, areaId) { return request<import("./contracts.js").AutonomyScopes>("/autonomy" + scopeQuery(projectId, areaId)); },
    saveAutonomy(policy, projectId, areaId) {
      return request<import("./contracts.js").AutonomyScopes>("/autonomy" + scopeQuery(projectId, areaId), { method: "POST", body: JSON.stringify({ policy }) });
    },
    getExecutionSettings(projectId) { return request("/execution-settings" + scopeQuery(projectId), { cache: "no-store" }); },
    saveExecutionSettings(settings, projectId) {
      return request("/execution-settings" + scopeQuery(projectId), { method: "POST", body: JSON.stringify({ settings }) });
    },
    getPurposeDefaults(projectId) { return request<import("./contracts.js").PurposeScopes>(purposeDefaults(projectId)); },
    savePurposeDefaults(defaults, projectId) {
      return request<import("./contracts.js").PurposeScopes>(purposeDefaults(projectId), { method: "POST", body: JSON.stringify({ defaults }) });
    },
    getWorktreeCommitFiles(taskId) {
      return request<import("./contracts.js").CommitFileGroup[]>(`/tasks/${encodeURIComponent(taskId)}/commit-files`);
    },
    async getDirectPublishing(taskId: string) {
      try { return await request<import("./contracts.js").DirectPublishingDirectory[]>(`/tasks/${encodeURIComponent(taskId)}/direct-publishing`); }
      catch (error) {
        if (error instanceof Error && "status" in error && error.status === 404 && /Rota n[aã]o encontrada/i.test(error.message)) throw new Error("A API local do Eleazar está desatualizada. O painel já recebeu a nova versão, mas o servidor ainda não. Quando não houver tarefas ou terminais ativos, reinicie o Eleazar (npm run control-room) e tente novamente.");
        throw error;
      }
    },
    async getSnapshot() {
      const snapshot = await request<ApiSnapshot>("/snapshot", { cache: "no-store" });
      const approvals = snapshot.tasks.filter((task) => task.status === "waiting_approval" && !snapshot.executions.some((run) => isLiveExecution(task, run))).map((task): Approval => ({
        id: task.id, taskId: task.id, title: task.title,
        description: "A tarefa esta aguardando uma decisao do operador no nucleo local.",
        action: "Liberar para a fila ou cancelar tarefa"
      }));
      return { projects: snapshot.projects, tasks: snapshot.tasks, runs: snapshot.executions, logs: snapshot.logs, approvals,
        actions: snapshot.actions ?? [], pullRequests: snapshot.pullRequests ?? [] } satisfies ControlRoomSnapshot;
    },
    getTaskFileRoots(taskId) { return request<ExplorerRoot[]>(`/tasks/${encodeURIComponent(taskId)}/files/roots`); },
    suggestFileEdit(scope, id, input, areaId) {
      return request<import("./contracts.js").EditSuggestion>(`/${scope}/${encodeURIComponent(id)}/edit-suggestion${scope === "projects" ? areaQuery(areaId) : ""}`, { method: "POST", body: JSON.stringify(input) });
    },
    listTaskFiles(taskId, directoryId, path = "") { return request<ExplorerListing>(`/tasks/${encodeURIComponent(taskId)}/files?${explorerQuery(directoryId, path)}`); },
    getTaskChanges(taskId, directoryId) { return request<ExplorerChanges>(`/tasks/${encodeURIComponent(taskId)}/changes?${explorerQuery(directoryId)}`); },
    getTaskFile(taskId, directoryId, path) { return request<ExplorerFile>(`/tasks/${encodeURIComponent(taskId)}/files/content?${explorerQuery(directoryId, path)}`); },
    saveTaskFile(taskId, directoryId, path, input) { return request<ExplorerFile>(`/tasks/${encodeURIComponent(taskId)}/files/content`, { method: "POST", body: JSON.stringify({ directoryId, path, ...input }) }); },
    searchTaskFiles(taskId, directoryId, query) { return request<ExplorerSearch>(`/tasks/${encodeURIComponent(taskId)}/files/search?${explorerQuery(directoryId)}&${new URLSearchParams({ q: query }).toString()}`); },
    listSkills() { return request<Skill[]>("/skills"); },
    async exportCatalog() {
      const response = await fetch(`${baseUrl}/catalog/export`);
      if (!response.ok) throw new Error(errorMessage(await response.json().catch(() => ({})), response.status));
      const fileName = /filename="([^"]+)"/.exec(response.headers.get("content-disposition") ?? "")?.[1] ?? "eleazar-catalogo.zip";
      return { blob: await response.blob(), fileName };
    },
    previewCatalogImport(source) { return request<CatalogImportPreview>("/catalog/import/preview", { method: "POST", body: JSON.stringify(source) }); },
    importCatalog(source, conflicts, review) { return request<CatalogImportResult>("/catalog/import", { method: "POST", body: JSON.stringify({ ...source, conflicts, ...review }) }); },
    previewCatalogUndo() { return request<import("./contracts.js").CatalogUndoPreview>("/catalog/import/undo"); },
    undoCatalogImport(revision) { return request<import("./contracts.js").CatalogUndoResult>("/catalog/import/undo", { method: "POST", body: JSON.stringify({ revision }) }); },
    createSkill(input) { return request<Skill>("/skills", { method: "POST", body: JSON.stringify(input) }); },
    updateSkill(skillId, input) { return request<Skill>(`/skills/${encodeURIComponent(skillId)}/update`, { method: "POST", body: JSON.stringify(input) }); },
    deleteSkill(skillId) { return request<Skill[]>(`/skills/${encodeURIComponent(skillId)}/delete`, { method: "POST", body: "{}" }); },
    listAgents() { return request<AgentProfile[]>("/agents"); },
    createAgent(input) { return request<AgentProfile>("/agents", { method: "POST", body: JSON.stringify(input) }); },
    updateAgent(agentId, input) { return request<AgentProfile>(`/agents/${encodeURIComponent(agentId)}/update`, { method: "POST", body: JSON.stringify(input) }); },
    deleteAgent(agentId) { return request<AgentProfile[]>(`/agents/${encodeURIComponent(agentId)}/delete`, { method: "POST", body: "{}" }); },
    pinTask(taskId, pinned) { return request<Task>(`/tasks/${encodeURIComponent(taskId)}/pin`, { method: "POST", body: JSON.stringify({ pinned }) }); },
    async deleteTask(taskId) { await request<unknown>(`/tasks/${encodeURIComponent(taskId)}/delete`, { method: "POST", body: "{}" }); },
    projectIconUrl(projectId) { return `${baseUrl}/projects/${encodeURIComponent(projectId)}/icon`; },
    listTerminals(projectId) { return request<TerminalSession[]>(`/projects/${encodeURIComponent(projectId)}/terminals`); },
    openTerminal(projectId, directoryId) { return request<TerminalSession>(`/projects/${encodeURIComponent(projectId)}/terminals`, { method: "POST", body: JSON.stringify({ directoryId }) }); },
    sendTerminalInput(sessionId, command) { return request<TerminalSession>(`/terminals/${encodeURIComponent(sessionId)}/input`, { method: "POST", body: JSON.stringify({ command }) }); },
    closeTerminal(sessionId) { return request<TerminalSession>(`/terminals/${encodeURIComponent(sessionId)}/close`, { method: "POST", body: "{}" }); },
    async streamTerminalEvents(sessionId, options) {
      const headers: Record<string, string> = { accept: "text/event-stream" };
      if (options.afterId) headers["last-event-id"] = options.afterId;
      const response = await fetch(`${baseUrl}/terminals/${encodeURIComponent(sessionId)}/events`, { headers, signal: options.signal });
      if (!response.ok) {
        const body: unknown = await response.json().catch(() => ({}));
        throw new Error(errorMessage(body, response.status));
      }
      if (!response.body) throw new Error("A API local nao retornou um fluxo de eventos.");
      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      const parser = createSseParser<TerminalEvent>(isTerminalEvent);
      let exited = false;
      const deliver = (events: TerminalEvent[]) => { for (const event of events) { options.onEvent(event); if (event.kind === "exit") exited = true; } };
      try {
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          deliver(parser.push(decoder.decode(value, { stream: true })));
        }
        deliver(parser.push(decoder.decode()));
      } finally {
        await reader.cancel().catch(() => undefined);
      }
      return exited;
    },
    getProjectGitHistory(projectId, directoryId, areaId) { return request<ProjectGitHistory>(`/projects/${encodeURIComponent(projectId)}/git-history?${inArea(explorerQuery(directoryId), areaId)}`); },
    suggestProjectCommit(projectId, input, areaId) { return git<CommitSuggestion>(projectId, "suggest", input, areaId); },
    previewProjectGit(projectId, input, areaId) { return git<GitPreview>(projectId, "preview", input, areaId); },
    confirmProjectGit(projectId, input, areaId) { return git<{ result: string }>(projectId, "confirm", input, areaId); },
    getProjectAreaPullRequest(projectId, directoryId, areaId) { return request(`/projects/${encodeURIComponent(projectId)}/git/pr${areaQuery(areaId)}`, { method: "POST", body: JSON.stringify({ directoryId }) }); },
    getProjectFileRoots(projectId, areaId) { return request<ExplorerRoot[]>(`/projects/${encodeURIComponent(projectId)}/files/roots${areaQuery(areaId)}`); },
    listProjectFiles(projectId, directoryId, path = "", areaId) { return request<ExplorerListing>(`/projects/${encodeURIComponent(projectId)}/files?${inArea(explorerQuery(directoryId, path), areaId)}`); },
    getProjectChanges(projectId, directoryId, areaId) { return request<ExplorerChanges>(`/projects/${encodeURIComponent(projectId)}/changes?${inArea(explorerQuery(directoryId), areaId)}`); },
    getProjectFile(projectId, directoryId, path, areaId, reviewed) { return request<ExplorerFile>(`/projects/${encodeURIComponent(projectId)}/files/content?${inArea(explorerQuery(directoryId, path), areaId)}${reviewed ? "&reviewed=true" : ""}`); },
    saveProjectFile(projectId, directoryId, path, input, areaId) { return request<ExplorerFile>(`/projects/${encodeURIComponent(projectId)}/files/content${areaQuery(areaId)}`, { method: "POST", body: JSON.stringify({ directoryId, path, ...input }) }); },
    searchProjectFiles(projectId, directoryId, query, areaId) { return request<ExplorerSearch>(`/projects/${encodeURIComponent(projectId)}/files/search?${inArea(explorerQuery(directoryId), areaId)}&${new URLSearchParams({ q: query }).toString()}`); },
    listExecutionHistory(query) { return request(`/executions?${filterQuery(query)}`, { cache: "no-store" }); },
    getExecutionDetail(executionId: string) { return request<ExecutionDetail>(`/executions/${encodeURIComponent(executionId)}`); },
    antigravityLogin(action) {
      return request<{ state: import("./contracts.js").ProviderLoginState }>("/providers/antigravity/login", action ? { method: "POST", body: JSON.stringify({ action }) } : undefined);
    },
    getProviderStatuses(refresh = false, setup = false) {
      const query = new URLSearchParams();
      if (refresh) query.set("refresh", "true");
      if (setup) query.set("setup", "true");
      return request<ProviderStatus[]>(`/providers/status${query.size ? "?" + query : ""}`);
    },
    updateProviderCli(provider, expectedVersion, expectedRelease) {
      return request<{ statuses: ProviderStatus[]; before: string; after: string | null }>(`/providers/${encodeURIComponent(provider)}/update-cli`, { method: "POST", body: JSON.stringify({ expectedVersion, expectedRelease }) });
    },
    verifyProvider(provider) { return request<ProviderStatus[]>(`/providers/${encodeURIComponent(provider)}/verify`, { method: "POST", body: "{}" }); },
    getExecutionLimits() { return request<ExecutionLimits>("/execution-limits"); },
    saveExecutionLimits(limits) { return request<ExecutionLimits>("/execution-limits", { method: "POST", body: JSON.stringify(limits) }); },
    updateProvider(provider, patch) { return request<ProviderStatus[]>(`/providers/${encodeURIComponent(provider)}/settings`, { method: "POST", body: JSON.stringify(patch) }); },
    registerProject(input: RegisterProjectInput) { return request<Project>("/projects", { method: "POST", body: JSON.stringify(input) }); },
    updateProject(projectId, input) { return request<Project>(`/projects/${encodeURIComponent(projectId)}/update`, { method: "POST", body: JSON.stringify(input) }); },
    updateProjectIsolation(projectId, isolation) { return request<Project>(`/projects/${encodeURIComponent(projectId)}/settings`, { method: "POST", body: JSON.stringify({ isolation }) }); },
    getProjectBrief(projectId) { return request(`/projects/${encodeURIComponent(projectId)}/brief`); },
    saveProjectBrief(projectId, input) { return request(`/projects/${encodeURIComponent(projectId)}/brief`, { method: "POST", body: JSON.stringify(input) }); },
    updateProjectAutoDelegate(projectId, autoDelegate) { return request<Project>(`/projects/${encodeURIComponent(projectId)}/settings`, { method: "POST", body: JSON.stringify({ autoDelegate }) }); },
    createTask(input: CreateTaskInput, execute) {
      return request<import("./contracts.js").CreatedTask>("/tasks", { method: "POST", body: JSON.stringify(execute ? { ...input, execute } : input) });
    },
    getProviderConfig(provider: AcpProvider, directoryId: string) { return request<ProviderConfig>(`/providers/${provider}/config?directoryId=${encodeURIComponent(directoryId)}`); },
    getCodexConfig(directoryId: string) { return request<CodexConfig>(`/providers/codex/config?directoryId=${encodeURIComponent(directoryId)}`); },
    executeTask(taskId: string, provider?: ExecutionProvider, options?: ExecuteOptions) {
      const body: Record<string, string> = provider ? { provider } : {};
      if (options?.model) body.model = options.model;
      if (options?.sessionId) body.sessionId = options.sessionId;
      if (options?.editPolicy) body.editPolicy = options.editPolicy;
      return request<Task>(`/tasks/${encodeURIComponent(taskId)}/execute`, { method: "POST", body: JSON.stringify(body) });
    },
    async cancelExecution(executionId) { await request<unknown>(`/executions/${encodeURIComponent(executionId)}/cancel`, { method: "POST", body: "{}" }); },
    async respondPermission(executionId, permissionId, optionId) {
      await request<unknown>(`/executions/${encodeURIComponent(executionId)}/permissions/${encodeURIComponent(permissionId)}`, { method: "POST", body: JSON.stringify({ optionId }) });
    },
    async streamExecutionEvents(executionId: string, options: EventStreamOptions) {
      const headers: Record<string, string> = { accept: "text/event-stream" };
      if (options.afterId) headers["last-event-id"] = options.afterId;
      const response = await fetch(`${baseUrl}/executions/${encodeURIComponent(executionId)}/events`, { headers, signal: options.signal });
      if (!response.ok) {
        const body: unknown = await response.json().catch(() => ({}));
        throw new Error(errorMessage(body, response.status));
      }
      if (!response.body) throw new Error("A API local nao retornou um fluxo de eventos.");
      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      const parser = createSseParser();
      let terminal = false;
      const deliver = (events: ExecutionEvent[]) => {
        for (const event of events) { options.onEvent(event); if (terminalEventKinds.includes(event.kind)) terminal = true; }
      };
      try {
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          deliver(parser.push(decoder.decode(value, { stream: true })));
        }
        deliver(parser.push(decoder.decode()));
      } finally {
        await reader.cancel().catch(() => undefined);
      }
      return terminal;
    },
    listTemplates() { return request<TaskTemplate[]>("/templates"); },
    createTemplate(input) { return request<TaskTemplate>("/templates", { method: "POST", body: JSON.stringify(input) }); },
    deleteTemplate(templateId) { return request<TaskTemplate[]>(`/templates/${encodeURIComponent(templateId)}/delete`, { method: "POST", body: "{}" }); },
    startComparison(input, providers) {
      return request<ComparisonStart>("/comparisons", { method: "POST", body: JSON.stringify({ projectId: input.projectId, targetDirectoryId: input.targetDirectoryId, title: input.title, prompt: input.prompt, priority: input.priority, ...(input.kind ? { kind: input.kind } : {}), providers }) });
    },
    chooseComparisonAttempt(comparisonId, taskId) {
      return request<Task[]>(`/comparisons/${encodeURIComponent(comparisonId)}/choose`, { method: "POST", body: JSON.stringify({ taskId }) });
    },
    resumeTask(taskId, editPolicy) {
      return request<Task>(`/tasks/${encodeURIComponent(taskId)}/resume`, { method: "POST", body: JSON.stringify(editPolicy ? { editPolicy } : {}) });
    },
    sendTaskMessage(taskId, prompt, editPolicy) {
      return request<Task>(`/tasks/${encodeURIComponent(taskId)}/messages`, { method: "POST", body: JSON.stringify({ prompt, ...(editPolicy ? { editPolicy } : {}) }) });
    },
    requestTaskAction(taskId: string, input: OutboundActionInput) {
      return request<TaskOutboundAction>(`/tasks/${encodeURIComponent(taskId)}/actions`, { method: "POST", body: JSON.stringify(input) });
    },
    decideTaskAction(actionId: string, decision: "approve" | "reject") {
      return request<TaskOutboundAction>(`/actions/${encodeURIComponent(actionId)}/decision`, { method: "POST", body: JSON.stringify({ decision }) });
    },
    removeTaskWorktrees(taskId: string) {
      return request<Task>(`/tasks/${encodeURIComponent(taskId)}/worktrees/remove`, { method: "POST", body: "{}" });
    },
    refreshPullRequests(taskId?: string) {
      return request<PullRequestRefresh>(`${taskId ? `/tasks/${encodeURIComponent(taskId)}` : ""}/pull-requests/refresh`, { method: "POST", body: "{}" });
    },
    async retryTask(taskId) {
      await request<Task>(`/tasks/${encodeURIComponent(taskId)}/transition`, { method: "POST", body: JSON.stringify({ status: "queued", actor: "local-operator", reason: "reenfileirada pelo operador" }) });
    },
    async decideApproval(taskId, decision) {
      await request<Task>(`/tasks/${encodeURIComponent(taskId)}/transition`, { method: "POST", body: JSON.stringify({ status: decision === "approve" ? "queued" : "cancelled", actor: "local-operator", reason: decision === "approve" ? "aprovada pelo operador" : "cancelada pelo operador" }) });
    }
  };
}
function errorMessage(body: unknown, status: number): string {
  return body && typeof body === "object" && "error" in body && typeof body.error === "string" ? body.error : `A API local respondeu com erro ${status}.`;
}

/**
 * Incremental Server-Sent Events parser. Accepts arbitrary chunk boundaries and yields
 * only well-formed execution events; comments, heartbeats and malformed JSON are ignored.
 * An unterminated trailing frame is discarded, as the SSE specification requires.
 */
function isExecutionEvent(item: unknown): item is ExecutionEvent {
  const event = item as Partial<ExecutionEvent> | null;
  return Boolean(event && typeof event.id === "string" && typeof event.kind === "string" && typeof event.sequence === "number" && event.payload && typeof event.payload === "object");
}
function isConversationEvent(item: unknown): item is import("./contracts.js").ConversationEvent {
  const event = item as { id?: unknown; kind?: unknown; sequence?: unknown; payload?: unknown } | null;
  return Boolean(event && typeof event.id === "string" && typeof event.kind === "string" && typeof event.sequence === "number" && event.payload && typeof event.payload === "object");
}
function isTerminalEvent(item: unknown): item is TerminalEvent {
  const event = item as Partial<TerminalEvent> | null;
  return Boolean(event && typeof event.id === "string" && typeof event.kind === "string" && typeof event.sequence === "number");
}

export function createSseParser<T = ExecutionEvent>(accept: (item: unknown) => item is T = isExecutionEvent as unknown as (item: unknown) => item is T) {
  let buffer = "";
  let data: string[] = [];
  return {
    push(chunk: string): T[] {
      const out: T[] = [];
      buffer += chunk;
      // A trailing CR may be the first half of a CRLF split across chunks; hold it back.
      const held = buffer.endsWith("\r") ? "\r" : "";
      const parts = buffer.slice(0, buffer.length - held.length).split(/\r\n|\n|\r/);
      buffer = (parts.pop() ?? "") + held;
      for (const line of parts) {
        if (line === "") {
          if (!data.length) continue;
          const text = data.join("\n");
          data = [];
          try {
            const item: unknown = JSON.parse(text);
            if (accept(item)) out.push(item);
          } catch { /* A foreign or truncated frame must not break the stream. */ }
          continue;
        }
        if (line.startsWith(":")) continue;
        const colon = line.indexOf(":");
        const field = colon === -1 ? line : line.slice(0, colon);
        let value = colon === -1 ? "" : line.slice(colon + 1);
        if (value.startsWith(" ")) value = value.slice(1);
        if (field === "data") data.push(value);
      }
      return out;
    }
  };
}
