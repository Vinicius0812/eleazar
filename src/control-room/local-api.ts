import { pickPath } from "./path-dialog.js";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";

import { ControlRoomService, isTaskPriority } from "../core/control-room-service.js";
import { outboundActionKinds, taskActions, taskStatuses, type OutboundActionKind, type ProjectIsolation, type ProviderPreferencesPatch, type TaskAction, type TaskPriority, type TaskStatus } from "../core/control-room.js";
import { isProviderName, taskKinds, type EditPolicy } from "../core/contracts.js";
import type { ControlRoomTaskExecutor, CreateAndStartOptions } from "./task-executor.js";
import type { ProviderStatusService } from "./provider-status.js";
import { isStableRelease } from "./provider-releases.js";
import type { OutboundActionService } from "../core/outbound-actions.js";
import type { PullRequestService } from "../core/pull-requests.js";
import { maxPreviewBytes, TaskFileExplorer } from "./file-explorer.js";
import type { ProjectTerminals, TerminalEvent } from "./project-terminal.js";
import { findProjectIcon } from "./project-icon.js";
import { SkillCatalog } from "../core/skill-catalog.js";
import { applyImport, exportBundle, parseBundle, previewImport, type BundleFile, type ConflictChoice } from "../core/catalog-bundle.js";
import { createZip, readZip } from "../adapters/zip.js";
import type { CommitSuggestionService } from "./commit-suggestion.js";
import type { ConversationService } from "../core/conversation-service.js";
import type { CoordinationService } from "../core/coordination-service.js";
import type { CoordinationIndexState } from "../core/coordination.js";
import { maxMessageBodyBytes } from "../core/conversation-attachments.js";
import { resolveProposalChatReferences } from "./chat-references.js";
import { getProjectBrief, saveProjectBrief } from "../core/project-brief.js";
import { listProjectMemories, memoryHistory, saveProjectMemory, usableMemories } from "../core/project-memory.js";
import { usageHistory, type UsageHistoryFilter } from "../core/usage-history.js";
import { parseRoutingSettings, routingSettings } from "../core/routing-intelligence.js";
import { maxRoutingDecisions } from "../core/routing-intelligence-types.js";
import { conversationModes, type ConversationEvent, type ConversationMode, type ConversationSpace } from "../core/conversations.js";
import { ProjectAreas } from "./project-areas.js";
import { previewBrainContext } from "./brain-context-preview.js";
import { ProjectGit } from "./project-git.js";
import { parsePurposeDefaults, purposeChoice } from "../core/purpose-defaults.js";
import { autonomySettings, parseAutonomy } from "../core/autonomy.js";
import { areaTaskDiff } from "./area-task-review.js";
import { controlRoomInstanceHeader, controlRoomProtocolHeader } from "../core/control-room-host.js";
import { HostMaintenance } from "./host-maintenance.js";

const uiOrigins = new Set([
  "http://127.0.0.1:5173", "http://localhost:5173",
  "http://127.0.0.1:4173", "http://localhost:4173"
]);

/** A small, local JSON API intended for the future React Control Room UI. */
export function createControlRoomServer(service: ControlRoomService, executor?: ControlRoomTaskExecutor, providers?: ProviderStatusService, actions?: OutboundActionService, pullRequests?: PullRequestService, explorer: TaskFileExplorer = new TaskFileExplorer(service), terminals?: ProjectTerminals, suggestions?: CommitSuggestionService, conversations?: ConversationService, host = new HostMaintenance(), coordinations?: CoordinationService): Server {
  const areas = new ProjectAreas(service);
  const projectGit = new ProjectGit(service.store, explorer, suggestions, areas);
  return createServer(async (request, response) => {
    try {
      assertSafeLocalRequest(request);
      setLocalCors(response, request.headers.origin);
      const method = request.method ?? "GET";
      const path = new URL(request.url ?? "/", "http://127.0.0.1").pathname;
      if (method === "OPTIONS") {
        response.writeHead(204, { "access-control-allow-methods": "GET, POST, OPTIONS",
          "access-control-allow-headers": `content-type, last-event-id, ${controlRoomProtocolHeader}, ${controlRoomInstanceHeader}` });
        response.end();
        return;
      }
      const hostRoute = path.startsWith("/api/control-room/host/");
      if (method === "GET" && path === "/api/control-room/host/status") {
        response.setHeader("cache-control", "no-store");
        return json(response, 200, host.info());
      }
      const version = request.headers[controlRoomProtocolHeader];
      const instance = request.headers[controlRoomInstanceHeader];
      if ((hostRoute || version !== undefined || instance !== undefined) && !host.matches(version, instance)) {
        return json(response, 409, { error: "O servidor local mudou. Consulte o diagnóstico antes de continuar." });
      }
      if (method !== "GET" && method !== "HEAD") assertJsonMutation(request);
      if (method === "POST" && path === "/api/control-room/host/pick-path") {
        return json(response, 200, await pickPath(await readBody(request, 8192)));
      }
      if (method === "POST" && path === "/api/control-room/host/backup") return json(response, 201, await host.backup());
      if (method === "POST" && path === "/api/control-room/host/restart") {
        const restart = host.prepareRestart();
        response.once("finish", restart);
        response.once("close", () => { if (!response.writableFinished) restart(); });
        return json(response, 202, { restarting: true });
      }
      await host.request(async () => {
        if (routeUsageHistory(service, request, response)) return;
        if (await routeRoutingIntelligence(service, executor, areas, request, response)) return;
        if (await routeAreaMaintenance(areas, conversations, coordinations, request, response)) return;
        if (await routeMemories(service, areas, request, response)) return;
        if (await routeCoordinations(coordinations, areas, request, response)) return;
        if (await routeConversations(conversations, executor, service, explorer, request, response, coordinations)) return;
        await route(service, executor, providers, actions, pullRequests, explorer, terminals, request, response, projectGit, suggestions);
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : "Erro interno.";
      if (response.headersSent) {
        // A stream already started: closing it runs its cleanup, and the client reconnects from the last event it received.
        console.error("Resposta interrompida:", message);
        response.destroy();
        return;
      }
      const status = error instanceof Error ? (error as Error & { statusCode?: number }).statusCode : undefined;
      json(response, status ?? 400, { error: message });
    }
  });
}

/** State of every Area, archived ones included, and the operator's way out of an unavailable one. */
async function routeAreaMaintenance(areas: ProjectAreas, conversations: ConversationService | undefined, coordinations: CoordinationService | undefined, request: IncomingMessage, response: ServerResponse): Promise<boolean> {
  const { pathname } = new URL(request.url ?? "/", "http://127.0.0.1");
  const match = /^\/api\/control-room\/projects\/([^/]+)\/(?:areas-status|areas\/([^/]+)\/(relink|archive))$/.exec(pathname);
  if (!match?.[1]) return false;
  const projectId = decodeURIComponent(match[1]);
  if (!match[2]) {
    if (request.method !== "GET") return false;
    json(response, 200, areas.overview(projectId));
    return true;
  }
  if (request.method !== "POST") return false;
  const areaId = decodeURIComponent(match[2]);
  const body = await readBody(request);
  if (Object.entries(body).some(([key, value]) => match[3] === "archive" || (key !== "path" && key !== "directoryId") || typeof value !== "string" || !value)) {
    throw new Error("Informe somente a pasta da Área.");
  }
  if (conversations?.list(undefined, areaId).some(({ id }) => conversations.isActive(id) || coordinations?.isActive(id))) {
    throw Object.assign(new Error("Há uma conversa em andamento nesta Área. Aguarde ou cancele antes de continuar."), { statusCode: 409 });
  }
  json(response, 200, match[3] === "archive" ? areas.archive(projectId, areaId) : areas.relink(projectId, areaId, body as { path?: string; directoryId?: string }));
  return true;
}

async function route(service: ControlRoomService, executor: ControlRoomTaskExecutor | undefined, providers: ProviderStatusService | undefined, actions: OutboundActionService | undefined, pullRequests: PullRequestService | undefined, explorer: TaskFileExplorer, terminals: ProjectTerminals | undefined, request: IncomingMessage, response: ServerResponse, projectGit: ProjectGit, suggestions?: CommitSuggestionService): Promise<void> {
  const method = request.method ?? "GET";
  const url = new URL(request.url ?? "/", "http://127.0.0.1");
  const areaFor = (projectId: string): string | undefined => {
    const ids = url.searchParams.getAll("areaId");
    if (ids.length > 1 || ids[0] === "") throw new Error("Informe somente uma Área válida.");
    if (!ids[0]) return undefined;
    new ProjectAreas(service).require(projectId, ids[0]);
    return ids[0];
  };
  const review = /^\/api\/control-room\/tasks\/([^/]+)\/area-review\/([^/]+)\/([^/]+)$/.exec(url.pathname);
  if (method === "GET" && review?.[1] && review[2] && review[3]) {
    return json(response, 200, await areaTaskDiff(service, decodeURIComponent(review[1]), decodeURIComponent(review[2]), decodeURIComponent(review[3])));
  }
  const areaTasks = /^\/api\/control-room\/projects\/([^/]+)\/areas\/([^/]+)\/tasks$/.exec(url.pathname);
  if (method === "GET" && areaTasks?.[1] && areaTasks[2]) {
    const projectId = decodeURIComponent(areaTasks[1]);
    const areaId = decodeURIComponent(areaTasks[2]);
    new ProjectAreas(service).require(projectId, areaId);
    const tasks = service.listTasks(projectId).filter((task) => task.areaId === areaId);
    const runs = tasks.flatMap((task) => service.store.listExecutions(task.id).slice(0, 1)).map(({ output: _output, ...run }) => run);
    return json(response, 200, { tasks, runs });
  }
  const brainPreview = /^\/api\/control-room\/projects\/([^/]+)\/areas\/([^/]+)\/brain-preview$/.exec(url.pathname);
  if (method === "POST" && brainPreview?.[1] && brainPreview[2]) {
    const body = await readBody(request, 16_384);
    if (Object.keys(body).length !== 1 || !Object.hasOwn(body, "references")) throw new Error("Informe somente referências selecionadas.");
    response.setHeader("cache-control", "no-store");
    return json(response, 200, previewBrainContext(new ProjectAreas(service), decodeURIComponent(brainPreview[1]), decodeURIComponent(brainPreview[2]), body.references));
  }
  const projectAreas = /^\/api\/control-room\/projects\/([^/]+)\/areas(?:\/([^/]+)\/files)?$/.exec(url.pathname);
  if (projectAreas && projectAreas[1]) {
    const projectId = decodeURIComponent(projectAreas[1]);
    const areas = new ProjectAreas(service);
    if (method === "GET") return json(response, 200, projectAreas[2] ? await areas.files(projectId,
      decodeURIComponent(projectAreas[2]), url.searchParams.get("path") ?? "", url.searchParams.get("q") ?? undefined) : areas.list(projectId));
    if (method === "POST" && !projectAreas[2]) {
      const body = await readBody(request);
      return json(response, 201, areas.create(projectId, stringField(body, "directoryId"),
        typeof body.path === "string" ? body.path : "", stringField(body, "name")));
    }
  }
  const areaProjectRoute = /^\/api\/control-room\/projects\/[^/]+\/(?:files(?:\/.*)?|changes|edit-suggestion|git-history|git\/(?:suggest|preview|confirm|pr))$/.test(url.pathname);
  if (url.searchParams.has("areaId") && !(method === "GET" && url.pathname === "/api/control-room/tasks") &&
    url.pathname !== "/api/control-room/autonomy" && !areaProjectRoute) {
    throw new Error("Use a rota de arquivos ou conversas da Área.");
  }
  const areaTaskRoute = /^\/api\/control-room\/tasks\/([^/]+)\/(?:files(?:\/.*)?|changes|actions|direct-publishing|commit-files|commit-suggestion|edit-suggestion|pull-requests\/refresh|dispatch)$/.exec(url.pathname);
  if (areaTaskRoute?.[1] && service.getTask(decodeURIComponent(areaTaskRoute[1]))?.areaId !== undefined) {
    throw Object.assign(new Error("Esta operação ainda não está disponível para tarefas de Área."), { statusCode: 409 });
  }
  if (method === "GET" && url.pathname === "/api/control-room/snapshot") return json(response, 200, service.snapshot(true));
  if (url.pathname === "/api/control-room/autonomy" && (method === "GET" || method === "POST")) {
    const projectId = url.searchParams.get("projectId");
    const areaId = url.searchParams.get("areaId");
    if (url.searchParams.getAll("projectId").length > 1) throw new Error("Informe somente um projeto.");
    if (url.searchParams.getAll("areaId").length > 1 || areaId !== null && projectId === null) throw new Error("Informe uma Área e seu projeto.");
    if (projectId !== null && !service.getProject(projectId)) throw Object.assign(new Error("Projeto não encontrado."), { statusCode: 404 });
    if (areaId !== null) new ProjectAreas(service).require(projectId!, areaId);
    if (method === "POST") {
      const body = await readBody(request);
      if (Object.keys(body).length !== 1 || !Object.hasOwn(body, "policy")) throw new Error("Informe somente o campo policy.");
      const policy = body.policy === null ? null : parseAutonomy(body.policy);
      if (areaId !== null) service.store.saveAreaAutonomy(areaId, policy);
      else service.store.saveAutonomy(projectId, policy);
    }
    return json(response, 200, autonomySettings(service.store, projectId, areaId ?? undefined));
  }
  if (url.pathname === "/api/control-room/purpose-defaults" && (method === "GET" || method === "POST")) {
    const projectId = url.searchParams.get("projectId");
    if (projectId !== null && !service.getProject(projectId)) throw Object.assign(new Error("Projeto não encontrado."), { statusCode: 404 });
    if (method === "POST") {
      const body = await readBody(request, 16_384);
      service.store.savePurposeDefaults(projectId, parsePurposeDefaults(body.defaults, executor?.registry));
    }
    return json(response, 200, { global: service.store.getPurposeDefaults(null), project: projectId ? service.store.getPurposeDefaults(projectId) : {} });
  }
  if (url.pathname === "/api/control-room/execution-limits" && (method === "GET" || method === "POST")) {
    if (!executor) throw new Error("Executor nao configurado.");
    if (method === "GET") return json(response, 200, executor.executionLimits());
    const body = await readBody(request);
    return json(response, 200, executor.setExecutionLimits(body.global, body.providers));
  }
  if (method === "GET" && url.pathname === "/api/control-room/providers/status") {
    if (!providers) return json(response, 200, []);
    const force = url.searchParams.get("refresh") === "true";
    return json(response, 200, await (url.searchParams.get("setup") === "true" ? providers.listForSetup(force) : providers.list(force)));
  }
  if (url.pathname === "/api/control-room/providers/antigravity/login") {
    if (!providers) return json(response, 404, { error: "Login local não disponível." });
    if (method === "GET") return json(response, 200, { state: providers.login.state });
    if (method === "POST") {
      if (!request.headers.origin) return json(response, 403, { error: "Abra o Control Room local para entrar na conta." });
      const body = await readBody(request, 256);
      if (Object.keys(body).length !== 1 || (body.action !== "start" && body.action !== "cancel")) {
        return json(response, 400, { error: "Selecione iniciar ou cancelar o login." });
      }
      if (body.action === "start") await providers.startAntigravityLogin();
      else providers.login.cancel();
      return json(response, 200, { state: providers.login.state });
    }
  }
  const providerConfigMatch = /^\/api\/control-room\/providers\/([a-z][a-z0-9-]{0,31})\/config$/.exec(url.pathname);
  if (method === "GET" && providerConfigMatch?.[1]) {
    if (!executor) throw new Error("Executor ACP nao configurado.");
    const directoryId = url.searchParams.get("directoryId");
    if (!directoryId) throw new Error("Informe directoryId para o catalogo ACP.");
    return json(response, 200, await executor.providerConfig(providerConfigMatch[1], directoryId));
  }
  const providerActionMatch = /^\/api\/control-room\/providers\/([a-z][a-z0-9-]{0,31})\/(settings|verify|update-cli)$/.exec(url.pathname);
  if (method === "POST" && providerActionMatch?.[1]) {
    if (!providers) throw new Error("Provedores nao configurados neste host local.");
    const body = await readBody(request);
    if (providerActionMatch[2] === "update-cli") {
      if (!request.headers.origin) return json(response, 403, { error: "Abra o Control Room local para atualizar o CLI." });
      if (Object.keys(body).length !== 2 || typeof body.expectedVersion !== "string" || body.expectedVersion.length > 128 ||
          !/^(?:codex(?:-cli)? )?\d+\.\d+\.\d+(?:-[\w.-]+)?(?:\+[\w.-]+)?$/.test(body.expectedVersion) || !isStableRelease(body.expectedRelease)) {
        return json(response, 400, { error: "Confirme a versão atual e a atualização disponível." });
      }
      return json(response, 200, await providers.updateCli(providerActionMatch[1], body.expectedVersion, body.expectedRelease));
    }
    return json(response, 200, providerActionMatch[2] === "verify"
      ? await providers.verify(providerActionMatch[1])
      : await providers.updatePreferences(providerActionMatch[1], preferencesPatch(body)));
  }
  const eventsMatch = /^\/api\/control-room\/executions\/([^/]+)\/events$/.exec(url.pathname);
  if (method === "GET" && eventsMatch?.[1]) {
    return streamExecutionEvents(service, decodeURIComponent(eventsMatch[1]), request, response);
  }
  const cancelMatch = /^\/api\/control-room\/executions\/([^/]+)\/cancel$/.exec(url.pathname);
  if (method === "POST" && cancelMatch?.[1]) {
    if (!executor) throw new Error("Executor nao configurado.");
    await readBody(request);
    const executionId = decodeURIComponent(cancelMatch[1]);
    executor.cancel(executionId);
    return json(response, 200, service.executionDetail(executionId)?.execution);
  }
  const permissionMatch = /^\/api\/control-room\/executions\/([^/]+)\/permissions\/([^/]+)$/.exec(url.pathname);
  if (method === "POST" && permissionMatch?.[1] && permissionMatch[2]) {
    if (!executor) throw new Error("Executor nao configurado.");
    const body = await readBody(request);
    const executionId = decodeURIComponent(permissionMatch[1]);
    const permissionId = decodeURIComponent(permissionMatch[2]);
    executor.respondPermission(executionId, permissionId, stringField(body, "optionId"));
    return json(response, 200, service.store.getExecutionPermission(permissionId));
  }
  const executionMatch = /^\/api\/control-room\/executions\/([^/]+)$/.exec(url.pathname);
  if (method === "GET" && executionMatch?.[1]) {
    const detail = service.executionDetail(decodeURIComponent(executionMatch[1]));
    if (!detail) {
      const error = new Error("Execucao nao encontrada.");
      (error as Error & { statusCode?: number }).statusCode = 404;
      throw error;
    }
    return json(response, 200, detail);
  }
  const editMatch = /^\/api\/control-room\/(projects|tasks)\/([^/]+)\/edit-suggestion$/.exec(url.pathname);
  if (method === "POST" && editMatch?.[2]) {
    if (!suggestions) throw new Error("Sugestões não configuradas neste host. Continue manualmente.");
    const id = decodeURIComponent(editMatch[2]);
    const body = await readBody(request, 150_000);
    const areaId = editMatch[1] === "projects" ? areaFor(id) : undefined;
    const scope = editMatch[1] === "projects" ? { projectId: id, ...(areaId ? { areaId, reviewed: body.reviewed === true } : {}) } : id;
    const directoryId = stringField(body, "directoryId");
    const revision = stringField(body, "revision");
    const { selection, path, instruction } = body;
    if (typeof path !== "string" || typeof selection !== "string" || typeof instruction !== "string") {
      throw new Error("Informe o arquivo, o trecho selecionado e o pedido de edição.");
    }
    const verify = () => explorer.assertEditableSelection(scope, directoryId, path, revision, selection);
    verify();
    const choice = purposeChoice(body.provider, body.model);
    const result = await suggestions.suggestEdit({ selection, instruction,
      ...(choice ? { provider: choice.provider } : {}), ...(choice?.model ? { model: choice.model } : {}) },
      typeof scope === "string" ? service.getTask(scope)!.projectId : scope.projectId);
    verify();
    response.setHeader("cache-control", "no-store");
    return json(response, 200, result);
  }
  // Read-only file explorer of a task: its worktree, or the project folder when it runs in place.
  const filesMatch = /^\/api\/control-room\/tasks\/([^/]+)\/(files\/roots|files\/content|files\/search|files|changes)$/.exec(url.pathname);
  if (method === "POST" && filesMatch?.[1] && filesMatch[2] === "files/content") {
    const body = await readBody(request, maxPreviewBytes * 6 + 1_024);
    if (typeof body.content !== "string" || typeof body.path !== "string") throw new Error("Informe o caminho e o conteúdo do arquivo.");
    return json(response, 200, await explorer.save(decodeURIComponent(filesMatch[1]), stringField(body, "directoryId"), body.path, { content: body.content, revision: stringField(body, "revision") }));
  }
  if (method === "GET" && filesMatch?.[1] && filesMatch[2]) {
    const taskId = decodeURIComponent(filesMatch[1]);
    if (filesMatch[2] === "files/roots") return json(response, 200, explorer.roots(taskId));
    const directoryId = url.searchParams.get("directoryId");
    if (!directoryId) throw new Error("Informe directoryId.");
    const path = url.searchParams.get("path") ?? "";
    if (filesMatch[2] === "files") return json(response, 200, await explorer.list(taskId, directoryId, path));
    if (filesMatch[2] === "changes") return json(response, 200, await explorer.changes(taskId, directoryId));
    if (filesMatch[2] === "files/search") return json(response, 200, await explorer.search(taskId, directoryId, (url.searchParams.get("q") ?? "").slice(0, 200)));
    return json(response, 200, await explorer.file(taskId, directoryId, path));
  }
  if (url.pathname === "/api/control-room/templates" && (method === "GET" || method === "POST")) {
    if (method === "GET") return json(response, 200, service.listTemplates());
    const body = await readBody(request); const priority = optionalString(body, "priority"); const kind = optionalString(body, "kind");
    if (priority && !isTaskPriority(priority)) throw new Error("Prioridade invalida.");
    if (kind && !taskKinds.includes(kind as typeof taskKinds[number])) throw new Error("Tipo de tarefa invalido.");
    const title = optionalString(body, "title"); const projectId = optionalString(body, "projectId");
    return json(response, 201, service.createTemplate({ name: stringField(body, "name"), prompt: stringField(body, "prompt"),
      ...(title ? { title } : {}), ...(projectId ? { projectId } : {}),
      ...(priority ? { priority: priority as TaskPriority } : {}), ...(kind ? { kind: kind as typeof taskKinds[number] } : {}) }));
  }
  const templateDeleteMatch = /^\/api\/control-room\/templates\/([^/]+)\/delete$/.exec(url.pathname);
  if (method === "POST" && templateDeleteMatch?.[1]) {
    await readBody(request);
    service.deleteTemplate(decodeURIComponent(templateDeleteMatch[1]));
    return json(response, 200, service.listTemplates());
  }
  // Skills and agent profiles of the Eleazar, usable with any provider.
  // The catalog as a .zip: skills/<nome>/SKILL.md and agents/<nome>.json (see catalog-bundle.ts).
  if (url.pathname.startsWith("/api/control-room/catalog/")) {
    const catalog = new SkillCatalog(service.store);
    if (method === "GET" && url.pathname === "/api/control-room/catalog/export") {
      const files = exportBundle(catalog.listSkills(), catalog.listAgents());
      const zip = createZip(files.map((file) => ({ path: `eleazar-catalogo/${file.path}`, data: Buffer.from(file.text, "utf8") })));
      response.writeHead(200, { "content-type": "application/zip", "content-disposition": `attachment; filename="eleazar-catalogo-${new Date().toISOString().slice(0, 10)}.zip"`, "content-length": zip.length });
      response.end(zip);
      return;
    }
    if (method === "POST" && (url.pathname === "/api/control-room/catalog/import/preview" || url.pathname === "/api/control-room/catalog/import")) {
      const body = await readBody(request, 40_000_000);
      const bundle = parseBundle(bundleFiles(body));
      if (url.pathname.endsWith("/preview")) return json(response, 200, previewImport(catalog, bundle));
      const choice = optionalString(body, "conflicts") ?? "skip";
      if (choice !== "skip" && choice !== "replace" && choice !== "duplicate") throw new Error("Escolha invalida para conflitos.");
      return json(response, 200, { ...applyImport(catalog, bundle, choice as ConflictChoice), skillsTotal: catalog.listSkills().length, agentsTotal: catalog.listAgents().length });
    }
  }
  if (url.pathname.startsWith("/api/control-room/skills") || url.pathname.startsWith("/api/control-room/agents")) {
    const catalog = new SkillCatalog(service.store);
    if (method === "GET" && url.pathname === "/api/control-room/skills") return json(response, 200, catalog.listSkills());
    if (method === "GET" && url.pathname === "/api/control-room/agents") return json(response, 200, catalog.listAgents());
    if (method === "POST" && url.pathname === "/api/control-room/skills") {
      const body = await readBody(request);
      return json(response, 201, catalog.createSkill({ name: stringField(body, "name"), description: optionalString(body, "description") ?? "", content: stringField(body, "content") }));
    }
    if (method === "POST" && url.pathname === "/api/control-room/agents") return json(response, 201, catalog.createAgent(agentInput(await readBody(request))));
    const itemMatch = /^\/api\/control-room\/(skills|agents)\/([^/]+)\/(update|delete)$/.exec(url.pathname);
    if (method === "POST" && itemMatch?.[1] && itemMatch[2] && itemMatch[3]) {
      const id = decodeURIComponent(itemMatch[2]);
      const body = await readBody(request);
      if (itemMatch[1] === "skills") {
        if (itemMatch[3] === "delete") { catalog.deleteSkill(id); return json(response, 200, catalog.listSkills()); }
        return json(response, 200, catalog.updateSkill(id, { name: stringField(body, "name"), description: optionalString(body, "description") ?? "", content: stringField(body, "content") }));
      }
      if (itemMatch[3] === "delete") { catalog.deleteAgent(id); return json(response, 200, catalog.listAgents()); }
      return json(response, 200, catalog.updateAgent(id, agentInput(body)));
    }
  }
  // Bash in one of the project's folders, opened and driven only by the local operator.
  const projectTerminalMatch = /^\/api\/control-room\/projects\/([^/]+)\/terminals$/.exec(url.pathname);
  if (projectTerminalMatch?.[1] && (method === "GET" || method === "POST")) {
    if (!terminals) throw new Error("Terminal nao configurado neste host local.");
    const projectId = decodeURIComponent(projectTerminalMatch[1]);
    if (method === "GET") return json(response, 200, terminals.list(projectId));
    return json(response, 201, terminals.open(projectId, stringField(await readBody(request), "directoryId")));
  }
  const terminalMatch = /^\/api\/control-room\/terminals\/([^/]+)\/(events|input|close)$/.exec(url.pathname);
  if (terminalMatch?.[1] && terminalMatch[2]) {
    if (!terminals) throw new Error("Terminal nao configurado neste host local.");
    const sessionId = decodeURIComponent(terminalMatch[1]);
    if (method === "GET" && terminalMatch[2] === "events") return streamTerminal(terminals, sessionId, request, response);
    if (method === "POST" && terminalMatch[2] === "input") {
      const body = await readBody(request);
      const command = typeof body.command === "string" ? body.command : "";
      if (!command.trim()) throw new Error("Campo obrigatorio: command");
      terminals.write(sessionId, command);
      return json(response, 202, terminals.get(sessionId));
    }
    if (method === "POST" && terminalMatch[2] === "close") { await readBody(request); return json(response, 200, await terminals.close(sessionId)); }
  }
  const iconMatch = /^\/api\/control-room\/projects\/([^/]+)\/icon$/.exec(url.pathname);
  if (method === "GET" && iconMatch?.[1]) {
    const project = service.getProject(decodeURIComponent(iconMatch[1]));
    if (!project) throw Object.assign(new Error("Projeto local nao encontrado."), { statusCode: 404 });
    const icon = await findProjectIcon(project);
    if (!icon) throw Object.assign(new Error("O projeto nao tem favicon."), { statusCode: 404 });
    // Served only as an image: nothing in an SVG may run if the address is opened directly.
    response.writeHead(200, { "content-type": icon.contentType, "cache-control": "max-age=300", "x-content-type-options": "nosniff",
      "content-security-policy": "default-src 'none'; style-src 'unsafe-inline'; sandbox" });
    response.end(icon.body);
    return;
  }
  const projectGitMatch = /^\/api\/control-room\/projects\/([^/]+)\/git\/(suggest|preview|confirm|pr)$/.exec(url.pathname);
  if (method === "POST" && projectGitMatch?.[1]) {
    const projectId = decodeURIComponent(projectGitMatch[1]);
    const areaId = areaFor(projectId);
    const body = await readBody(request);
    const directoryId = stringField(body, "directoryId");
    if (projectGitMatch[2] === "pr") return json(response, 200, await projectGit.pullRequest(projectId, directoryId, areaId));
    if (projectGitMatch[2] === "confirm") return json(response, 200, await projectGit.confirm(projectId, directoryId, stringField(body, "id"), areaId));
    const files = arrayOfStrings(body.files ?? [], "files");
    if (projectGitMatch[2] === "suggest") return json(response, 200, await projectGit.suggest(projectId, directoryId, files, optionalString(body, "context"), purposeChoice(body.provider, body.model), areaId));
    if (body.kind !== "commit" && body.kind !== "push") throw new Error("Escolha commit ou push.");
    return json(response, 200, await projectGit.preview(projectId, directoryId, body.kind, files, optionalString(body, "title"), optionalString(body, "body"), areaId));
  }
  // The same read-only explorer over the project's own folders.
  const projectFilesMatch = /^\/api\/control-room\/projects\/([^/]+)\/(files\/roots|files\/content|files\/search|files|changes|git-history)$/.exec(url.pathname);
  if (method === "POST" && projectFilesMatch?.[1] && projectFilesMatch[2] === "files/content") {
    const body = await readBody(request, maxPreviewBytes * 6 + 1_024);
    if (typeof body.content !== "string" || typeof body.path !== "string") throw new Error("Informe o caminho e o conteúdo do arquivo.");
    const projectId = decodeURIComponent(projectFilesMatch[1]);
    const areaId = areaFor(projectId);
    const revision = areaId && body.revision === null ? null : stringField(body, "revision");
    return json(response, 200, await explorer.save({ projectId, ...(areaId ? { areaId, reviewed: body.reviewed === true } : {}) },
      stringField(body, "directoryId"), body.path, { content: body.content, revision }));
  }
  if (method === "GET" && projectFilesMatch?.[1] && projectFilesMatch[2]) {
    const projectId = decodeURIComponent(projectFilesMatch[1]);
    const areaId = areaFor(projectId);
    const scope = { projectId, ...(areaId ? { areaId, reviewed: url.searchParams.get("reviewed") === "true" } : {}) };
    if (projectFilesMatch[2] === "files/roots") return json(response, 200, areaId ? explorer.areaRoots(projectId, areaId) : explorer.projectRoots(projectId));
    const directoryId = url.searchParams.get("directoryId");
    if (!directoryId) throw new Error("Informe directoryId.");
    if (projectFilesMatch[2] === "git-history") return json(response, 200, areaId
      ? await projectGit.history(projectId, directoryId, areaId) : await explorer.gitHistory(projectId, directoryId));
    const path = url.searchParams.get("path") ?? "";
    if (projectFilesMatch[2] === "files") return json(response, 200, await explorer.list(scope, directoryId, path));
    if (projectFilesMatch[2] === "changes") return json(response, 200, await explorer.changes(scope, directoryId));
    if (projectFilesMatch[2] === "files/search") return json(response, 200, await explorer.search(scope, directoryId, (url.searchParams.get("q") ?? "").slice(0, 200)));
    return json(response, 200, await explorer.file(scope, directoryId, path));
  }
  const projectBriefMatch = /^\/api\/control-room\/projects\/([^/]+)\/brief$/.exec(url.pathname);
  if (projectBriefMatch?.[1]) {
    const projectId = decodeURIComponent(projectBriefMatch[1]);
    if (method === "GET") return json(response, 200, getProjectBrief(service.store, projectId));
    if (method === "POST") return json(response, 200, saveProjectBrief(service.store, projectId, await readBody(request, 64_000)));
  }
  if (method === "GET" && url.pathname === "/api/control-room/projects") return json(response, 200, service.store.listProjects());
  if (method === "GET" && url.pathname === "/api/control-room/tasks") {
    const projectId = url.searchParams.get("projectId");
    const areaId = url.searchParams.get("areaId");
    if (areaId !== null) new ProjectAreas(service).require(projectId ?? "", areaId);
    return json(response, 200, service.listTasks(projectId ?? undefined).filter((task) => task.areaId === (areaId ?? undefined)));
  }
  if (method === "POST" && url.pathname === "/api/control-room/projects") {
    const body = await readBody(request);
    const directories = optionalDirectories(body.directories);
    const isolation = optionalString(body, "isolation");
    return json(response, 201, service.registerProject({
      name: stringField(body, "name"),
      ...(isolation ? { isolation: isolation as ProjectIsolation } : {}),
      ...(directories ? { directories } : { path: stringField(body, "path") })
    }));
  }
  const projectUpdateMatch = /^\/api\/control-room\/projects\/([^/]+)\/update$/.exec(url.pathname);
  if (method === "POST" && projectUpdateMatch?.[1]) {
    const body = await readBody(request);
    if (!Array.isArray(body.directories) || !body.directories.length) throw new Error("Campo directories deve conter ao menos um diretorio.");
    const directories = body.directories.map((item: unknown) => {
      if (!item || typeof item !== "object" || Array.isArray(item)) throw new Error("Diretorio invalido.");
      const value = item as Record<string, unknown>;
      const id = typeof value.id === "string" ? value.id.trim() : ""; const name = typeof value.name === "string" ? value.name.trim() : "";
      const path = typeof value.path === "string" ? value.path.trim() : "";
      if (!id && !path) throw new Error("Cada novo diretorio exige path.");
      return { ...(id ? { id } : {}), ...(name ? { name } : {}), ...(path ? { path } : {}) };
    });
    const isolation = optionalString(body, "isolation");
    return json(response, 200, service.updateProject(decodeURIComponent(projectUpdateMatch[1]), { name: stringField(body, "name"), directories,
      ...(isolation ? { isolation: isolation as ProjectIsolation } : {}) }));
  }
  const projectSettingsMatch = /^\/api\/control-room\/projects\/([^/]+)\/settings$/.exec(url.pathname);
  if (method === "POST" && projectSettingsMatch?.[1]) {
    const body = await readBody(request);
    const projectId = decodeURIComponent(projectSettingsMatch[1]);
    if (body.autoDelegate !== undefined && typeof body.autoDelegate !== "boolean") throw new Error("Campo invalido: autoDelegate");
    const isolation = optionalString(body, "isolation");
    if (!isolation && body.autoDelegate === undefined) throw new Error("Informe isolation ou autoDelegate.");
    let project = isolation ? service.setProjectIsolation(projectId, isolation as ProjectIsolation) : null;
    if (typeof body.autoDelegate === "boolean") project = service.setProjectAutoDelegate(projectId, body.autoDelegate);
    return json(response, 200, project);
  }
  if (method === "POST" && url.pathname === "/api/control-room/tasks") {
    const body = await readBody(request); const priority = optionalString(body, "priority"); const kind = optionalString(body, "kind");
    const areaId = body.areaId === undefined ? undefined : stringField(body, "areaId");
    const projectId = stringField(body, "projectId");
    const areaContext = areaId === undefined ? undefined : getAreaTaskContext(service, projectId, areaId, body);
    if (priority && !isTaskPriority(priority)) throw new Error("Prioridade invalida.");
    if (kind && !taskKinds.includes(kind as typeof taskKinds[number])) throw new Error("Tipo de tarefa invalido.");
    const targetDirectoryId = optionalString(body, "targetDirectoryId");
    const directoryIds = optionalArrayOfStrings(body.directoryIds, "directoryIds");
    // The operator picked these folders themselves in the form: several folders need no second approval.
    const scopeConfirmed = body.scopeConfirmed === true;
    const input = { projectId, ...(areaId === undefined ? {} : { areaId }), title: stringField(body, "title"), prompt: stringField(body, "prompt") + (areaContext ?? ""), ...(priority ? { priority: priority as TaskPriority } : {}), ...(kind ? { kind: kind as typeof taskKinds[number] } : {}), ...(targetDirectoryId ? { targetDirectoryId } : {}), ...(directoryIds ? { directoryIds } : {}), ...(scopeConfirmed ? { scopeConfirmed } : {}), ...taskGuidance(body) };
    // "Criar e executar": the same task, started right away with the chosen agent (or Automático).
    const execute = executeOptions(body.execute);
    if (!execute) return json(response, 201, service.createTask(input));
    if (!executor) throw new Error("Executor de provedores nao configurado neste host local.");
    const result = await executor.createAndStart(input, execute);
    return json(response, 201, { ...result.task, ...(result.executionError ? { executionError: result.executionError } : {}) });
  }
  const transitionMatch = /^\/api\/control-room\/tasks\/([^/]+)\/transition$/.exec(url.pathname);
  if (method === "POST" && transitionMatch?.[1]) {
    const body = await readBody(request); const status = stringField(body, "status");
    if (!taskStatuses.includes(status as TaskStatus)) throw new Error("Status invalido.");
    return json(response, 200, service.transitionTask(transitionMatch[1], status as TaskStatus, optionalString(body, "actor") ?? "local-api", optionalString(body, "reason")));
  }
  const dispatchMatch = /^\/api\/control-room\/tasks\/([^/]+)\/dispatch$/.exec(url.pathname);
  if (method === "POST" && dispatchMatch?.[1]) {
    const body = await readBody(request);
    rejectAreaTask(body);
    // Naming a provider here would skip the login confirmation that execute does.
    if (optionalString(body, "selectedProvider")) throw new Error("Escolha o provedor em execute, que confirma a autenticacao.");
    const actions = arrayOfStrings(body.requestedActions, "requestedActions") as TaskAction[];
    if (!actions.every((action) => taskActions.includes(action))) throw new Error("Acao de despacho invalida.");
    return json(response, 202, await service.dispatch(dispatchMatch[1], { selectedProvider: null, reason: stringField(body, "reason"), candidates: [], requestedActions: actions }));
  }
  const executeMatch = /^\/api\/control-room\/tasks\/([^/]+)\/execute$/.exec(url.pathname);
  if (method === "POST" && executeMatch?.[1]) {
    if (!executor) throw new Error("Executor de provedores nao configurado neste host local.");
    const body = await readBody(request);
    const choice = purposeChoice(body.provider, body.model);
    const sessionId = optionalString(body, "sessionId");
    return json(response, 202, await executor.start(executeMatch[1], choice?.provider, choice?.model ?? undefined, sessionId, undefined, turnEditPolicy(body)));
  }
  const messageMatch = /^\/api\/control-room\/tasks\/([^/]+)\/messages$/.exec(url.pathname);
  if (method === "POST" && messageMatch?.[1]) {
    if (!executor) throw new Error("Executor de provedores nao configurado neste host local.");
    const body = await readBody(request);
    const provider = optionalString(body, "provider");
    if (provider !== undefined && !isProviderName(provider)) throw new Error("Provedor invalido.");
    return json(response, 202, await executor.continueTask(messageMatch[1], stringField(body, "prompt"), provider, optionalString(body, "model"), turnEditPolicy(body)));
  }
  if (method === "POST" && url.pathname === "/api/control-room/comparisons") {
    if (!executor) throw new Error("Executor de provedores nao configurado neste host local.");
    const body = await readBody(request); const priority = optionalString(body, "priority"); const kind = optionalString(body, "kind");
    rejectAreaTask(body);
    if (priority && !isTaskPriority(priority)) throw new Error("Prioridade invalida.");
    if (kind && !taskKinds.includes(kind as typeof taskKinds[number])) throw new Error("Tipo de tarefa invalido.");
    const providers = arrayOfStrings(body.providers, "providers");
    if (providers.length < 2 || providers.length > 3 || !providers.every(isProviderName)) throw new Error("Informe de dois a tres provedores validos para comparar.");
    const targetDirectoryId = optionalString(body, "targetDirectoryId");
    return json(response, 202, await executor.startComparison({ projectId: stringField(body, "projectId"), title: stringField(body, "title"), prompt: stringField(body, "prompt"),
      ...(priority ? { priority: priority as TaskPriority } : {}), ...(kind ? { kind: kind as typeof taskKinds[number] } : {}),
      ...(targetDirectoryId ? { targetDirectoryId, directoryIds: [targetDirectoryId] } : {}), ...taskGuidance(body) }, providers));
  }
  const comparisonMatch = /^\/api\/control-room\/comparisons\/([^/]+)(\/choose)?$/.exec(url.pathname);
  if (comparisonMatch?.[1]) {
    const comparisonId = decodeURIComponent(comparisonMatch[1]);
    if (method === "GET" && !comparisonMatch[2]) return json(response, 200, service.listComparison(comparisonId));
    if (method === "POST" && comparisonMatch[2]) {
      const taskId = stringField(await readBody(request), "taskId");
      if (service.getTask(taskId)?.comparisonId !== comparisonId) throw new Error("A tarefa nao pertence a esta comparacao.");
      service.chooseComparisonAttempt(taskId);
      return json(response, 200, service.listComparison(comparisonId));
    }
  }
  const taskManageMatch = /^\/api\/control-room\/tasks\/([^/]+)\/(pin|delete)$/.exec(url.pathname);
  if (method === "POST" && taskManageMatch?.[1]) {
    const taskId = decodeURIComponent(taskManageMatch[1]);
    const body = await readBody(request);
    if (taskManageMatch[2] === "pin") {
      if (typeof body.pinned !== "boolean") throw new Error("Campo obrigatorio: pinned");
      return json(response, 200, service.pinTask(taskId, body.pinned));
    }
    service.deleteTask(taskId);
    return json(response, 200, { deleted: taskId });
  }
  const resumeMatch = /^\/api\/control-room\/tasks\/([^/]+)\/resume$/.exec(url.pathname);
  if (method === "POST" && resumeMatch?.[1]) {
    if (!executor) throw new Error("Executor de provedores nao configurado neste host local.");
    const body = await readBody(request);
    return json(response, 202, await executor.resume(decodeURIComponent(resumeMatch[1]), turnEditPolicy(body)));
  }
  const worktreeMatch = /^\/api\/control-room\/tasks\/([^/]+)\/worktrees\/remove$/.exec(url.pathname);
  if (method === "POST" && worktreeMatch?.[1]) {
    await readBody(request);
    return json(response, 200, await service.removeTaskWorktrees(worktreeMatch[1]));
  }
  const suggestionMatch = /^\/api\/control-room\/tasks\/([^/]+)\/commit-suggestion$/.exec(url.pathname);
  const commitFilesMatch = /^\/api\/control-room\/tasks\/([^/]+)\/commit-files$/.exec(url.pathname);
  if (method === "GET" && commitFilesMatch?.[1] && actions) {
    return json(response, 200, await actions.worktreeCommitFiles(decodeURIComponent(commitFilesMatch[1])));
  }
  if (method === "POST" && suggestionMatch?.[1]) {
    const body = await readBody(request, 1_024);
    if (!suggestions) throw new Error("Sugestões não configuradas neste host. Continue manualmente.");
    return json(response, 200, await suggestions.suggest(decodeURIComponent(suggestionMatch[1]), purposeChoice(body.provider, body.model)));
  }
  const taskActionsMatch = /^\/api\/control-room\/tasks\/([^/]+)\/actions$/.exec(url.pathname);
  const directPublishingMatch = /^\/api\/control-room\/tasks\/([^/]+)\/direct-publishing$/.exec(url.pathname);
  if (method === "GET" && directPublishingMatch?.[1]) {
    if (!actions) throw new Error("Acoes de saida nao configuradas neste host local.");
    return json(response, 200, await actions.directDirectories(decodeURIComponent(directPublishingMatch[1])));
  }
  if (taskActionsMatch?.[1] && (method === "GET" || method === "POST")) {
    if (!actions) throw new Error("Acoes de saida nao configuradas neste host local.");
    if (method === "GET") return json(response, 200, actions.list(taskActionsMatch[1]));
    const body = await readBody(request); const kind = stringField(body, "kind");
    if (!outboundActionKinds.includes(kind as OutboundActionKind)) throw new Error("Acao de saida invalida.");
    const title = optionalString(body, "title"); const text = optionalString(body, "body");
    const directoryId = optionalString(body, "directoryId");
    const expectedBranch = optionalString(body, "expectedBranch");
    const files = body.files === undefined ? undefined : arrayOfStrings(body.files, "files");
    const selection = body.filesByDirectory;
    if (selection !== undefined && (typeof selection !== "object" || selection === null || Array.isArray(selection))) throw new Error("Seleção de arquivos inválida.");
    const filesByDirectory = selection === undefined ? undefined : Object.fromEntries(Object.entries(selection).map(([id, paths]) => [id, arrayOfStrings(paths, "filesByDirectory")]));
    const input = { kind: kind as OutboundActionKind, ...(title ? { title } : {}), ...(text ? { body: text } : {}), ...(directoryId ? { directoryId } : {}), ...(files ? { files } : {}), ...(filesByDirectory ? { filesByDirectory } : {}), ...(expectedBranch ? { expectedBranch } : {}) };
    // `confirmed`: the operator pressed the button of the review screen; record and run in one step.
    if (body.confirmed === true) {
      const done = await actions.requestAndRun(taskActionsMatch[1], input);
      if (pullRequests && done.status === "completed" && done.kind !== "commit") await pullRequests.refresh(done.taskId).catch(() => undefined);
      return json(response, 201, done);
    }
    return json(response, 201, await actions.request(taskActionsMatch[1], input));
  }
  const decisionMatch = /^\/api\/control-room\/actions\/([^/]+)\/decision$/.exec(url.pathname);
  if (method === "POST" && decisionMatch?.[1]) {
    if (!actions) throw new Error("Acoes de saida nao configuradas neste host local.");
    const decision = stringField(await readBody(request), "decision");
    if (decision !== "approve" && decision !== "reject") throw new Error("Decisao invalida.");
    const decided = await actions.decide(decodeURIComponent(decisionMatch[1]), decision);
    // A push or a new pull request changes what the forge reports; pick it up right away.
    if (pullRequests && decided.status === "completed" && decided.kind !== "commit") await pullRequests.refresh(decided.taskId).catch(() => undefined);
    return json(response, 200, decided);
  }
  const refreshMatch = /^\/api\/control-room\/(?:tasks\/([^/]+)\/)?pull-requests\/refresh$/.exec(url.pathname);
  if (method === "POST" && refreshMatch) {
    if (!pullRequests) throw new Error("Consulta de pull requests nao configurada neste host local.");
    await readBody(request);
    return json(response, 200, refreshMatch[1] ? await pullRequests.refresh(decodeURIComponent(refreshMatch[1])) : await pullRequests.refreshAll());
  }
  json(response, 404, { error: "Rota nao encontrada." });
}

/** Proposals being turned into tasks right now; a second click on Executar is refused. */
const startingProposals = new Set<string>();

function conversationSpace(value: unknown): ConversationSpace {
  if (value === "code" || value === "chat") return value;
  throw Object.assign(new Error("Espaço de conversa inválido."), { statusCode: 400 });
}

/** Executions and reported usage of tasks and coordinations. It only reads what is already recorded. */
function routeUsageHistory(service: ControlRoomService, request: IncomingMessage, response: ServerResponse): boolean {
  const { pathname, searchParams } = new URL(request.url ?? "/", "http://127.0.0.1");
  if (request.method !== "GET" || pathname !== "/api/control-room/usage-history") return false;
  const filter: Record<string, unknown> = {};
  for (const [name, value] of searchParams) {
    if (!["period", "projectId", "areaId", "provider", "model", "group", "limit"].includes(name) || !value || Object.hasOwn(filter, name)) throw new Error("Filtro do histórico inválido.");
    filter[name] = name === "limit" ? Number(value) : value;
  }
  // `usageHistory` checks every value, including that the Area belongs to the project.
  const history = usageHistory(service.store, filter as UsageHistoryFilter);
  response.setHeader("cache-control", "no-store");
  json(response, 200, history);
  return true;
}

/** Settings, ranking and audit of the choices made by Automatico, plus the operator's rating of an execution. */
async function routeRoutingIntelligence(service: ControlRoomService, executor: ControlRoomTaskExecutor | undefined, areas: ProjectAreas, request: IncomingMessage, response: ServerResponse): Promise<boolean> {
  const { pathname, searchParams } = new URL(request.url ?? "/", "http://127.0.0.1");
  const rated = /^\/api\/control-room\/executions\/([^/]+)\/feedback$/.exec(pathname);
  if (rated?.[1] && request.method === "POST") {
    const body = await readBody(request, 1_024);
    if (Object.keys(body).length !== 1 || !Object.hasOwn(body, "rating")) throw new Error("Informe somente o campo rating.");
    json(response, 200, { feedback: service.rateExecution(decodeURIComponent(rated[1]), body.rating) });
    return true;
  }
  const view = /^\/api\/control-room\/routing\/(settings|ranking|decisions)$/.exec(pathname)?.[1];
  if (!view || (request.method !== "GET" && !(view === "settings" && request.method === "POST"))) return false;
  const accepted = { settings: ["projectId"], ranking: ["projectId", "areaId", "kind"], decisions: ["projectId", "areaId", "kind", "limit"] }[view as "settings" | "ranking" | "decisions"];
  const filter: Record<string, string | undefined> = {};
  for (const [name, value] of searchParams) {
    if (!accepted.includes(name) || !value || Object.hasOwn(filter, name)) throw new Error("Filtro do roteamento inválido.");
    filter[name] = value;
  }
  const { projectId, areaId } = filter;
  const kind = taskKinds.find((item) => item === filter.kind);
  if (filter.kind !== undefined && !kind) throw new Error("Finalidade inválida.");
  if (projectId !== undefined && !service.getProject(projectId)) throw Object.assign(new Error("Projeto não encontrado."), { statusCode: 404 });
  if (areaId !== undefined) areas.require(projectId ?? "", areaId);
  response.setHeader("cache-control", "no-store");
  if (view === "settings") {
    if (request.method === "POST") {
      const body = await readBody(request, 4_096);
      if (Object.keys(body).length !== 1 || !Object.hasOwn(body, "settings")) throw new Error("Informe somente o campo settings.");
      service.store.saveRoutingSettings(projectId ?? null, body.settings === null ? null : parseRoutingSettings(body.settings));
    }
    json(response, 200, routingSettings(service.store, projectId ?? null));
  } else if (view === "ranking") {
    if (!executor) throw new Error("Executor nao configurado.");
    if (!projectId || !kind) throw new Error("Informe o projeto e a finalidade.");
    json(response, 200, await executor.previewRouting({ projectId, areaId: areaId ?? null, kind }));
  } else {
    const limit = filter.limit === undefined ? 20 : Number(filter.limit);
    if (!Number.isInteger(limit) || limit < 1 || limit > maxRoutingDecisions) throw new Error(`Informe um limite entre 1 e ${maxRoutingDecisions}.`);
    json(response, 200, { items: service.store.listRoutingDecisions({ ...(projectId ? { projectId } : {}), ...(areaId ? { areaId } : {}), ...(kind ? { kind } : {}), limit }) });
  }
  return true;
}

/** Reviewable memories of a project. Only the direct local UI can edit, approve or discard them. */
async function routeMemories(service: ControlRoomService, areas: ProjectAreas, request: IncomingMessage, response: ServerResponse): Promise<boolean> {
  const { pathname, searchParams } = new URL(request.url ?? "/", "http://127.0.0.1");
  const match = /^\/api\/control-room\/projects\/([^/]+)\/memories(?:\/([^/]+))?$/.exec(pathname);
  if (!match?.[1]) return false;
  const projectId = decodeURIComponent(match[1]);
  const id = match[2] === undefined ? undefined : decodeURIComponent(match[2]);
  if (request.method === "GET") {
    response.setHeader("cache-control", "no-store");
    if (id !== undefined) { json(response, 200, memoryHistory(service.store, projectId, id)); return true; }
    const areaIds = searchParams.getAll("areaId");
    const usable = searchParams.get("usable") === "true";
    if (areaIds.length > 1 || areaIds[0] === "" || (areaIds.length && !usable)) throw new Error("Filtro de memórias inválido.");
    if (areaIds[0]) areas.require(projectId, areaIds[0]);
    json(response, 200, usable ? usableMemories(service.store, projectId, areaIds[0] ?? null) : listProjectMemories(service.store, projectId));
    return true;
  }
  if (request.method !== "POST" || id === undefined) { json(response, 404, { error: "Rota nao encontrada." }); return true; }
  const body = await readBody(request, 32_000);
  if (!isDirectGroupUi(request)) throw Object.assign(new Error("Use a interface local direta para revisar memórias."), { statusCode: 403 });
  json(response, 200, saveProjectMemory(service.store, projectId, id, body));
  return true;
}

/** Multi-agent plans of a conversation. Anything that may reach a provider requires the direct local UI. */
async function routeCoordinations(coordinations: CoordinationService | undefined, areas: ProjectAreas, request: IncomingMessage, response: ServerResponse): Promise<boolean> {
  const { pathname, searchParams } = new URL(request.url ?? "/", "http://127.0.0.1");
  // The orchestration panel: one read-only index instead of one request per conversation.
  if (request.method === "GET" && pathname === "/api/control-room/coordinations") {
    if (!coordinations) throw Object.assign(new Error("Coordenação de modelos não configurada neste host local."), { statusCode: 404 });
    for (const name of ["state", "projectId", "areaId", "limit"]) {
      if (searchParams.getAll(name).length > 1 || searchParams.get(name) === "") throw new Error("Filtro de coordenações inválido.");
    }
    const projectId = searchParams.get("projectId");
    const areaId = searchParams.get("areaId");
    const limit = searchParams.get("limit");
    if (areaId !== null) areas.require(projectId ?? "", areaId);
    response.setHeader("cache-control", "no-store");
    json(response, 200, coordinations.index({ state: (searchParams.get("state") ?? "active") as CoordinationIndexState,
      ...(projectId === null ? {} : { projectId }), ...(areaId === null ? {} : { areaId }), ...(limit === null ? {} : { limit: Number(limit) }) }));
    return true;
  }
  const areaReviews = /^\/api\/control-room\/projects\/([^/]+)\/areas\/([^/]+)\/reviews$/.exec(pathname);
  if (request.method === "GET" && areaReviews?.[1] && areaReviews[2]) {
    json(response, 200, coordinations?.areaReviews(decodeURIComponent(areaReviews[1]), decodeURIComponent(areaReviews[2])) ?? []);
    return true;
  }
  const match = /^\/api\/control-room\/conversations\/([^/]+)\/coordinations(?:\/([^/]+)\/(plan|approve|cancel|decision|memories))?$/.exec(pathname);
  if (!match?.[1]) return false;
  if (!coordinations) throw Object.assign(new Error("Coordenação de modelos não configurada neste host local."), { statusCode: 404 });
  const conversationId = decodeURIComponent(match[1]);
  const id = match[2] === undefined ? undefined : decodeURIComponent(match[2]);
  if (request.method === "GET" && id === undefined) { json(response, 200, coordinations.list(conversationId)); return true; }
  if (request.method !== "POST") { json(response, 404, { error: "Rota nao encontrada." }); return true; }
  const body = await readBody(request, 300_000);
  const direct = isDirectGroupUi(request);
  if (id === undefined) json(response, 202, await coordinations.create(conversationId, body, direct));
  else if (match[3] === "plan") json(response, 200, await coordinations.save(conversationId, id, body, direct));
  else if (match[3] === "approve") json(response, 202, await coordinations.approve(conversationId, id, body, direct));
  else if (match[3] === "decision") json(response, 200, coordinations.decide(conversationId, id, body, direct));
  else if (match[3] === "memories") json(response, 200, coordinations.suggestMemories(conversationId, id, body, direct));
  else json(response, 200, coordinations.cancel(conversationId, id, body.subtaskId));
  return true;
}

/**
 * The main chat: conversations, messages (chat or coordinator), the replayable event stream and
 * the proposal cards. Returns false for any other path so the regular routes handle it.
 */
async function routeConversations(conversations: ConversationService | undefined, executor: ControlRoomTaskExecutor | undefined, service: ControlRoomService, explorer: TaskFileExplorer, request: IncomingMessage, response: ServerResponse, coordinations?: CoordinationService): Promise<boolean> {
  const url = new URL(request.url ?? "/", "http://127.0.0.1");
  if (!url.pathname.startsWith("/api/control-room/conversations") && !url.pathname.startsWith("/api/control-room/conversation-spaces/")) return false;
  const method = request.method ?? "GET";
  if (!conversations) throw Object.assign(new Error("Chat nao configurado neste host local."), { statusCode: 404 });
  if (method === "GET" && url.pathname === "/api/control-room/conversation-spaces/settings") {
    const space = url.searchParams.get("space");
    const discover = url.searchParams.get("discover") !== "false";
    json(response, 200, space === null
      ? await Promise.all([conversations.settings("code", false), conversations.settings("chat", discover)])
      : await conversations.settings(conversationSpace(space), discover));
    return true;
  }
  if (method === "GET" && url.pathname === "/api/control-room/conversation-spaces/group-chat") {
    json(response, 200, await conversations.groupChatOptions(isDirectGroupUi(request)));
    return true;
  }
  const spaceSettings = /^\/api\/control-room\/conversation-spaces\/([^/]+)\/settings$/.exec(url.pathname);
  if (method === "POST" && spaceSettings) {
    json(response, 200, await conversations.saveSettings(conversationSpace(spaceSettings[1]), await readBody(request)));
    return true;
  }
  if (url.pathname === "/api/control-room/conversations") {
    if (method === "GET") {
      const space = url.searchParams.get("space");
      const areaId = url.searchParams.get("areaId");
      if (areaId !== null) new ProjectAreas(service).require(url.searchParams.get("projectId") ?? "", areaId);
      json(response, 200, conversations.list(space === null ? undefined : conversationSpace(space), areaId ?? undefined));
      return true;
    }
    if (method === "POST") {
      const body = await readBody(request);
      const title = optionalString(body, "title"); const projectId = optionalString(body, "projectId");
      const areaId = body.areaId === undefined ? undefined : stringField(body, "areaId");
      json(response, 201, conversations.create({ ...(title ? { title } : {}), ...(projectId ? { projectId } : {}),
        ...(areaId === undefined ? {} : { areaId }),
        ...(body.space === undefined ? {} : { space: conversationSpace(body.space) }) }));
      return true;
    }
  }
  const attachment = /^\/api\/control-room\/conversations\/([^/]+)\/images\/([^/]+)$/.exec(url.pathname);
  if (method === "GET" && attachment?.[1] && attachment[2]) {
    const image = conversations.image(decodeURIComponent(attachment[1]), decodeURIComponent(attachment[2]));
    response.writeHead(200, { "content-type": image.mimeType, "content-length": image.size, "x-content-type-options": "nosniff", "cache-control": "no-store", "content-security-policy": "default-src 'none'; sandbox", "cross-origin-resource-policy": "same-origin" });
    response.end(image.bytes);
    return true;
  }
  const match = /^\/api\/control-room\/conversations\/([^/]+)(?:\/(messages\/context|messages\/group|messages|events|cancel|delete)|\/messages\/([^/]+)\/redirect|\/proposals\/([^/]+)\/(execute|dismiss|link))?$/.exec(url.pathname);
  if (!match?.[1]) { json(response, 404, { error: "Rota nao encontrada." }); return true; }
  const id = decodeURIComponent(match[1]);
  const action = match[2];
  if (method === "GET" && !action && !match[3] && !match[4]) { json(response, 200, conversations.get(id)); return true; }
  if (method === "GET" && action === "events") { streamConversationEvents(conversations, id, request, response); return true; }
  if (method !== "POST") { json(response, 404, { error: "Rota nao encontrada." }); return true; }
  const body = await readBody(request, action === "messages/context" ? maxMessageBodyBytes : action === "messages/group" ? 150_000 : undefined);
  if (action === "messages/group") { json(response, 202, await conversations.sendGroup(id, body, isDirectGroupUi(request))); return true; }
  if (action === "messages" || action === "messages/context") {
    const mode = body.mode === undefined ? conversations.defaultMode(id) : body.mode;
    if (!conversationModes.includes(mode as ConversationMode)) throw new Error("Modo de conversa invalido.");
    json(response, 202, await conversations.sendInput(id, typeof body.text === "string" ? body.text : "", mode as ConversationMode, body));
    return true;
  }
  if (action === "cancel") {
    const messageId = body.messageId;
    if (messageId !== undefined && (typeof messageId !== "string" || !messageId)) throw Object.assign(new Error("Resposta inválida."), { statusCode: 400 });
    conversations.cancel(id, messageId);
    json(response, 200, conversations.get(id));
    return true;
  }
  if (action === "delete") { coordinations?.assertIdle(id); conversations.delete(id); json(response, 200, { deleted: id }); return true; }
  if (match[3]) { json(response, 202, await conversations.redirectInput(id, decodeURIComponent(match[3]))); return true; }
  const proposalId = decodeURIComponent(match[4] ?? "");
  if (match[5] === "dismiss") { json(response, 200, conversations.updateProposal(id, proposalId, { status: "dismissed" })); return true; }
  // "Ajustar": the operator created the task from the detailed form; the card then follows that task.
  if (match[5] === "link") {
    const taskId = stringField(body, "taskId");
    const task = service.getTask(taskId);
    const { proposal } = conversations.proposal(id, proposalId);
    if (!task) throw Object.assign(new Error("Tarefa nao encontrada."), { statusCode: 404 });
    if (task.areaId !== proposal.areaId || (proposal.areaId !== undefined && task.projectId !== proposal.projectId)) {
      throw Object.assign(new Error("A tarefa não pertence ao escopo desta proposta."), { statusCode: 409 });
    }
    json(response, 200, conversations.updateProposal(id, proposalId, { status: "executed", taskId }));
    return true;
  }
  // Executar: the same action as "Criar e executar", with the folders the operator just confirmed on the card.
  if (!executor) throw new Error("Executor de provedores nao configurado neste host local.");
  if (startingProposals.has(proposalId)) throw Object.assign(new Error("Esta proposta ja esta sendo executada."), { statusCode: 409 });
  const { proposal } = conversations.proposal(id, proposalId);
  if (proposal.status !== "proposed") throw Object.assign(new Error("Esta proposta nao esta mais disponivel."), { statusCode: 409 });
  const provider = optionalString(body, "provider") ?? proposal.agent;
  if (provider !== "auto" && !isProviderName(provider)) throw new Error("Provedor invalido.");
  if (proposal.areaId !== undefined && (Object.hasOwn(body, "imageIds") || provider !== "auto" &&
    (executor.registry.get(provider)?.descriptor.areaExecution !== true || executor.registry.get(provider)?.descriptor.transport !== "acp"))) {
    throw Object.assign(new Error("Propostas de Área exigem um provedor ACP compatível, sem anexos."), { statusCode: 409 });
  }
  const images = conversations.proposalImages(id, proposal, body.imageIds);
  if (images.length && (!optionalString(body, "provider") || provider === "auto")) {
    throw Object.assign(new Error("Escolha qual provedor receberá as imagens."), { statusCode: 400 });
  }
  const model = optionalString(body, "model");
  startingProposals.add(proposalId);
  try {
    const refs = proposal.areaId === undefined && proposal.references?.length
      ? await resolveProposalChatReferences(proposal.references, proposal, { explorer, catalog: new SkillCatalog(service.store) }) : null;
    const areaContext = proposal.areaId === undefined ? undefined : getAreaTaskContext(service, proposal.projectId, proposal.areaId,
      { references: proposal.references });
    const pathPrompt = refs?.paths.length ? `\n\nReferências confirmadas (caminhos relativos às pastas identificadas):\n${JSON.stringify(refs.paths)}` : "";
    const result = await executor.createAndStart({ projectId: proposal.projectId, ...(proposal.areaId === undefined ? {} : { areaId: proposal.areaId }), targetDirectoryId: proposal.targetDirectoryId, directoryIds: proposal.directoryIds,
      title: proposal.title, prompt: proposal.prompt + (areaContext ?? pathPrompt), scopeConfirmed: true,
      ...(refs?.agentProfileId ? { agentProfileId: refs.agentProfileId, profileGuidanceOnly: true as const } : {}),
      ...(refs?.skillIds?.length ? { skillIds: refs.skillIds } : {}) },
      { ...(provider === "auto" && body.provider === undefined ? {} : { provider }), ...(model ? { model } : {}), ...(images.length ? { images } : {}), editPolicy: turnEditPolicy(body) });
    const message = conversations.updateProposal(id, proposalId, { status: "executed", taskId: result.task.id });
    json(response, 201, { message, task: result.task, ...(result.executionError ? { executionError: result.executionError } : {}) });
  } finally {
    startingProposals.delete(proposalId);
  }
  return true;
}

function streamConversationEvents(conversations: ConversationService, conversationId: string, request: IncomingMessage, response: ServerResponse): void {
  const lastId = request.headers["last-event-id"];
  let cursor = 0;
  if (lastId) {
    const match = new RegExp(`^${escapeRegExp(conversationId)}:(\\d+)$`).exec(Array.isArray(lastId) ? lastId[0] ?? "" : lastId);
    if (!match) throw new Error("Last-Event-ID invalido para esta conversa.");
    cursor = Number(match[1]);
  }
  const replay = conversations.events(conversationId, cursor);
  response.writeHead(200, { "content-type": "text/event-stream; charset=utf-8", "cache-control": "no-cache, no-transform", connection: "keep-alive", "x-accel-buffering": "no" });
  response.write(": connected\n\n");
  let closed = false;
  const deliver = (event: ConversationEvent) => {
    if (closed || event.sequence <= cursor) return;
    cursor = event.sequence;
    if (!response.write(`id: ${event.id}\nevent: ${event.kind}\ndata: ${JSON.stringify(event)}\n\n`)) { cleanup(); response.end(); }
  };
  const unsubscribe = conversations.onEvent(conversationId, deliver);
  const heartbeat = setInterval(() => { if (!closed) response.write(": heartbeat\n\n"); }, 15_000);
  heartbeat.unref();
  function cleanup() { if (closed) return; closed = true; clearInterval(heartbeat); unsubscribe(); }
  response.on("close", cleanup);
  for (const event of replay) deliver(event);
}

function streamExecutionEvents(service: ControlRoomService, executionId: string, request: IncomingMessage, response: ServerResponse): void {
  const execution = service.store.getExecution(executionId);
  if (!execution) {
    const error = new Error("Execucao nao encontrada.");
    (error as Error & { statusCode?: number }).statusCode = 404;
    throw error;
  }
  const lastId = request.headers["last-event-id"];
  let cursor = 0;
  if (lastId) {
    const match = new RegExp(`^${escapeRegExp(executionId)}:(\\d+)$`).exec(Array.isArray(lastId) ? lastId[0] ?? "" : lastId);
    if (!match) throw new Error("Last-Event-ID invalido para esta execucao.");
    cursor = Number(match[1]);
    if (!Number.isSafeInteger(cursor)) throw new Error("Last-Event-ID invalido.");
  }
  response.writeHead(200, { "content-type": "text/event-stream; charset=utf-8", "cache-control": "no-cache, no-transform", connection: "keep-alive", "x-accel-buffering": "no" });
  response.write(": connected\n\n");
  let closed = false;
  let heartbeat: ReturnType<typeof setInterval> | undefined;
  let unsubscribe = () => {};
  const cleanup = () => { if (closed) return; closed = true; if (heartbeat) clearInterval(heartbeat); unsubscribe(); };
  const deliver = (event: import("../core/control-room.js").ExecutionEvent) => {
    if (closed || event.sequence <= cursor) return;
    cursor = event.sequence;
    const writable = response.write(`id: ${event.id}\nevent: ${event.kind}\ndata: ${JSON.stringify(event)}\n\n`);
    if (!writable) { cleanup(); response.end(); return; }
    if (["completed", "failed", "cancelled", "interrupted"].includes(event.kind)) { cleanup(); response.end(); }
  };
  response.on("close", cleanup);
  unsubscribe = service.onExecutionEvent(executionId, deliver);
  for (const event of service.listExecutionEvents(executionId, cursor)) deliver(event);
  if (closed) return;
  if (["completed", "failed", "cancelled"].includes(service.store.getExecution(executionId)?.status ?? "")) {
    cleanup(); response.end(); return;
  }
  heartbeat = setInterval(() => { if (!closed) response.write(": heartbeat\n\n"); }, 15_000);
  heartbeat.unref();
}
function streamTerminal(terminals: ProjectTerminals, sessionId: string, request: IncomingMessage, response: ServerResponse): void {
  const info = terminals.get(sessionId);
  const lastId = request.headers["last-event-id"];
  const match = lastId ? new RegExp(`^${escapeRegExp(sessionId)}:(\\d+)$`).exec(Array.isArray(lastId) ? lastId[0] ?? "" : lastId) : null;
  if (lastId && !match) throw new Error("Last-Event-ID invalido para este terminal.");
  response.writeHead(200, { "content-type": "text/event-stream; charset=utf-8", "cache-control": "no-cache, no-transform", connection: "keep-alive", "x-accel-buffering": "no" });
  response.write(": connected\n\n");
  let closed = false;
  let heartbeat: ReturnType<typeof setInterval> | undefined;
  let unsubscribe = () => {};
  const cleanup = () => { if (closed) return; closed = true; if (heartbeat) clearInterval(heartbeat); unsubscribe(); };
  const deliver = (event: TerminalEvent) => {
    if (closed) return;
    response.write(`id: ${event.id}\nevent: ${event.kind}\ndata: ${JSON.stringify(event)}\n\n`);
    if (event.kind === "exit") { cleanup(); response.end(); }
  };
  response.on("close", cleanup);
  unsubscribe = terminals.subscribe(sessionId, match ? Number(match[1]) : 0, deliver);
  if (closed) return;
  if (info.closed) { cleanup(); response.end(); return; }
  heartbeat = setInterval(() => { if (!closed) response.write(": heartbeat\n\n"); }, 15_000);
  heartbeat.unref();
}
function escapeRegExp(value: string): string { return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"); }

/** Files of a catalog import: attached one by one (folder or files) or as a .zip in base64. */
function bundleFiles(body: Record<string, unknown>): BundleFile[] {
  if (typeof body.zipBase64 === "string") {
    return readZip(Buffer.from(body.zipBase64, "base64")).filter((entry) => /\.(md|json)$/i.test(entry.path)).map((entry) => ({ path: entry.path, text: entry.data.toString("utf8") }));
  }
  if (!Array.isArray(body.files) || body.files.length > 5_000) throw new Error("Envie os arquivos da pasta ou um .zip.");
  return body.files.map((item) => {
    if (!item || typeof item !== "object" || typeof (item as BundleFile).path !== "string" || typeof (item as BundleFile).text !== "string") throw new Error("Arquivo invalido na importacao.");
    return { path: (item as BundleFile).path, text: (item as BundleFile).text };
  });
}

async function readBody(request: IncomingMessage, limit = 1_000_000): Promise<Record<string, unknown>> {
  let text = "";
  let byteLength = 0;
  const decoder = new TextDecoder();
  for await (const chunk of request) {
    const bytes = typeof chunk === "string" ? Buffer.from(chunk) : chunk;
    byteLength += bytes.byteLength;
    if (byteLength > limit) throw new Error(`Corpo da requisicao excede ${Math.round(limit / 1_000_000)} MB.`);
    text += decoder.decode(bytes, { stream: true });
  }
  text += decoder.decode();
  try { const parsed: unknown = JSON.parse(text || "{}"); if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error(); return parsed as Record<string, unknown>; }
  catch { throw new Error("Corpo JSON invalido."); }
}
function getAreaTaskContext(service: ControlRoomService, projectId: string, areaId: string, body: Record<string, unknown>): string {
  const areas = new ProjectAreas(service);
  const { references } = areas.references(projectId, areaId, body.references, false);
  if (["additionalDirectories", "additionalRoots", "extraDirectories", "scopeRoots", "scopePath", "scope", "expandedScope", "roots", "managedWorktreeRoots", "images", "imageIds", "includeReferenceContents", "projectBriefRevision"].some((key) => Object.hasOwn(body, key))) {
    throw new Error("Contexto ou ampliação indisponível para tarefas de Área.");
  }
  return references.length ? "\n\nArquivos e pastas de referência (caminhos relativos à Área):\n" + JSON.stringify(references.flatMap((ref) => "path" in ref ? [{ kind: ref.kind, path: ref.path || "." }] : [])) : "";
}

function rejectAreaTask(body: Record<string, unknown>): void {
  if (Object.hasOwn(body, "areaId")) throw new Error("Esta operação não aceita definir ou trocar a Área.");
}
function turnEditPolicy(body: Record<string, unknown>): EditPolicy {
  rejectAreaTask(body);
  if (Object.hasOwn(body, "autonomy") || Object.hasOwn(body, "policy")) throw new Error("Use as configurações de autonomia para definir o perfil.");
  if (["additionalDirectories", "additionalRoots", "extraDirectories", "scopeRoots", "scopePath", "scope", "expandedScope", "roots", "directoryIds", "managedWorktreeRoots"].some((key) => Object.hasOwn(body, key))) throw new Error("Ampliação de escopo por turno indisponível: os locks e a atribuição de arquivos só cobrem os diretórios já aprovados na tarefa.");
  if (body.editPolicy === undefined) return "scope";
  if (body.editPolicy !== "scope" && body.editPolicy !== "review") throw new Error("Política de edição inválida.");
  return body.editPolicy;
}
/** `execute` of POST /tasks: absent or false creates only; true or an object also starts the task. */
function executeOptions(value: unknown): CreateAndStartOptions | null {
  if (value === undefined || value === false || value === null) return null;
  if (value === true) return {};
  if (typeof value !== "object" || Array.isArray(value)) throw new Error("Campo invalido: execute");
  const body = value as Record<string, unknown>;
  const choice = purposeChoice(body.provider, body.model);
  const editPolicy = turnEditPolicy(body);
  return { ...(choice ? { provider: choice.provider } : {}), ...(choice?.model ? { model: choice.model } : {}), editPolicy };
}
function stringField(body: Record<string, unknown>, name: string): string { const value = optionalString(body, name); if (!value) throw new Error(`Campo obrigatorio: ${name}`); return value; }
function optionalString(body: Record<string, unknown>, name: string): string | undefined { const value = body[name]; return typeof value === "string" ? value.trim() : undefined; }
/** Agent profile and skills chosen for a new task. */
function taskGuidance(body: Record<string, unknown>): { agentProfileId?: string; skillIds?: string[] } {
  const agentProfileId = optionalString(body, "agentProfileId");
  const skillIds = body.skillIds === undefined ? undefined : arrayOfStrings(body.skillIds, "skillIds");
  return { ...(agentProfileId ? { agentProfileId } : {}), ...(skillIds?.length ? { skillIds } : {}) };
}
function agentInput(body: Record<string, unknown>) {
  const provider = body.provider === null ? null : optionalString(body, "provider") ?? null;
  const model = body.model === null ? null : optionalString(body, "model") ?? null;
  return { name: stringField(body, "name"), role: optionalString(body, "role") ?? "", instructions: typeof body.instructions === "string" ? body.instructions : "",
    skillIds: body.skillIds === undefined ? [] : arrayOfStrings(body.skillIds, "skillIds"), provider, model };
}
function preferencesPatch(body: Record<string, unknown>): ProviderPreferencesPatch {
  const patch: ProviderPreferencesPatch = {};
  for (const name of ["enabled", "automatic"] as const) {
    const value = body[name];
    if (value === undefined) continue;
    if (typeof value !== "boolean") throw new Error(`Campo invalido: ${name}`);
    patch[name] = value;
  }
  if (body.dailyTokenBudget !== undefined) {
    const value = body.dailyTokenBudget;
    if (value !== null && (typeof value !== "number" || !Number.isSafeInteger(value) || value <= 0)) throw new Error("Campo invalido: dailyTokenBudget");
    patch.dailyTokenBudget = value;
  }
  for (const name of ["executablePath", "defaultModel"] as const) {
    const value = body[name];
    if (value === undefined) continue;
    if (value !== null && (typeof value !== "string" || value.length > 500)) throw new Error(`Campo invalido: ${name}`);
    patch[name] = value?.trim() || null;
  }
  return patch;
}
function optionalDirectories(value: unknown): Array<{ name?: string; path: string }> | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value) || !value.length) throw new Error("Campo directories deve conter ao menos um diretorio.");
  return value.map((directory) => {
    if (!directory || typeof directory !== "object" || Array.isArray(directory)) throw new Error("Diretorio invalido.");
    const item = directory as Record<string, unknown>;
    const path = typeof item.path === "string" ? item.path.trim() : "";
    const name = typeof item.name === "string" ? item.name.trim() : undefined;
    if (!path) throw new Error("Cada diretorio exige path.");
    return { path, ...(name ? { name } : {}) };
  });
}
function optionalArrayOfStrings(value: unknown, name: string): string[] | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value) || !value.length || !value.every((item) => typeof item === "string" && item.trim())) throw new Error(`Campo invalido: ${name}`);
  return value.map((item) => item.trim());
}
function arrayOfStrings(value: unknown, name: string): string[] { if (!Array.isArray(value) || !value.every((item) => typeof item === "string")) throw new Error(`Campo obrigatorio: ${name}`); return value; }
function json(response: ServerResponse, status: number, body: unknown): void { response.writeHead(status, { "content-type": "application/json; charset=utf-8" }); response.end(JSON.stringify(body)); }

function assertSafeLocalRequest(request: IncomingMessage): void {
  const host = loopbackHost(request.headers.host);
  if (!isLoopbackAddress(request.socket.remoteAddress) || !host) {
    const error = new Error("A API local exige origem de rede e Host loopback.");
    (error as Error & { statusCode?: number }).statusCode = 403;
    throw error;
  }
  const origin = request.headers.origin;
  const sameOrigin = origin === host.origin && Number(host.port || "80") === request.socket.localPort;
  if (origin !== undefined && !sameOrigin && !uiOrigins.has(origin)) {
    const error = new Error("Origin nao autorizada para a API local.");
    (error as Error & { statusCode?: number }).statusCode = 403;
    throw error;
  }
}

/** Live group requests must come from the direct loopback browser UI, never a forwarded UI. */
function isDirectGroupUi(request: IncomingMessage): boolean {
  const origin = request.headers.origin;
  const host = loopbackHost(request.headers.host);
  if (!origin || !uiOrigins.has(origin) || !host || Number(host.port || "80") !== request.socket.localPort ||
      !isLoopbackAddress(request.socket.localAddress) || request.headers["sec-fetch-mode"] !== "cors" ||
      request.headers["sec-fetch-site"] !== "same-site") return false;
  return !Object.keys(request.headers).some((name) => name === "forwarded" || name === "via" || name.startsWith("x-forwarded-"));
}

function assertJsonMutation(request: IncomingMessage): void {
  const mediaType = request.headers["content-type"]?.split(";", 1)[0]?.trim().toLowerCase();
  if (mediaType !== "application/json") {
    const error = new Error("Mutacoes locais exigem Content-Type application/json.");
    (error as Error & { statusCode?: number }).statusCode = 415;
    throw error;
  }
}

function setLocalCors(response: ServerResponse, origin: string | undefined): void {
  response.setHeader("vary", "Origin");
  if (origin) response.setHeader("access-control-allow-origin", origin);
}

function loopbackHost(host: string | undefined): URL | undefined {
  if (!host || !/^(?:localhost|127\.0\.0\.1|\[::1\])(?::\d{1,5})?$/i.test(host)) return undefined;
  try { return new URL(`http://${host}`); } catch { return undefined; }
}
function isLoopbackAddress(address: string | undefined): boolean {
  return address === "127.0.0.1" || address === "::1" || address === "::ffff:127.0.0.1";
}
