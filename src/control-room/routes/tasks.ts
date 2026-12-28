import { isProviderName } from "../../core/contracts.js";
import { taskActions, taskStatuses, type TaskAction, type TaskStatus } from "../../core/control-room.js";
import { purposeChoice } from "../../core/purpose-defaults.js";
import { arrayOfStrings, json, optionalArrayOfStrings, optionalString, readBody, stringField } from "../http.js";
import type { ControlRoomTaskExecutor } from "../task-executor.js";
import type { RouteContext } from "./context.js";
import { executeOptions, getAreaTaskContext, rejectAreaTask, taskClassification, taskGuidance, turnEditPolicy } from "./task-input.js";

/** Requests saved to start new tasks from them. */
export async function routeTemplates({ service, request, response, method, url }: RouteContext): Promise<boolean> {
  if (url.pathname === "/api/control-room/templates") {
    if (method === "GET") return json(response, 200, service.listTemplates());
    if (method !== "POST") return false;
    const body = await readBody(request);
    const classification = taskClassification(body);
    const title = optionalString(body, "title"); const projectId = optionalString(body, "projectId");
    return json(response, 201, service.createTemplate({ name: stringField(body, "name"), prompt: stringField(body, "prompt"),
      ...(title ? { title } : {}), ...(projectId ? { projectId } : {}), ...classification }));
  }
  const deleteMatch = /^\/api\/control-room\/templates\/([^/]+)\/delete$/.exec(url.pathname);
  if (method !== "POST" || !deleteMatch?.[1]) return false;
  await readBody(request);
  service.deleteTemplate(decodeURIComponent(deleteMatch[1]));
  return json(response, 200, service.listTemplates());
}

/** Creates and lists tasks, and drives the turns of one task. */
export async function routeTasks(context: RouteContext): Promise<boolean> {
  const { service, executor, areas, request, response, method, url } = context;
  if (url.pathname === "/api/control-room/tasks") {
    if (method === "POST") return createTask(context);
    if (method !== "GET") return false;
    const projectId = url.searchParams.get("projectId");
    const areaId = url.searchParams.get("areaId");
    if (areaId !== null) areas.require(projectId ?? "", areaId);
    return json(response, 200, service.listTasks(projectId ?? undefined).filter((task) => task.areaId === (areaId ?? undefined)));
  }
  const match = /^\/api\/control-room\/tasks\/([^/]+)\/(transition|dispatch|execute|messages|pin|delete|resume|worktrees\/remove)$/.exec(url.pathname);
  if (method !== "POST" || !match?.[1]) return false;
  const taskId = decodeURIComponent(match[1]);
  switch (match[2]) {
    case "transition": {
      const body = await readBody(request); const status = stringField(body, "status");
      if (!taskStatuses.includes(status as TaskStatus)) throw new Error("Status invalido.");
      return json(response, 200, service.transitionTask(taskId, status as TaskStatus, optionalString(body, "actor") ?? "local-api", optionalString(body, "reason")));
    }
    case "dispatch": {
      const body = await readBody(request);
      rejectAreaTask(body);
      // Naming a provider here would skip the login confirmation that execute does.
      if (optionalString(body, "selectedProvider")) throw new Error("Escolha o provedor em execute, que confirma a autenticacao.");
      const actions = arrayOfStrings(body.requestedActions, "requestedActions") as TaskAction[];
      if (!actions.every((action) => taskActions.includes(action))) throw new Error("Acao de despacho invalida.");
      return json(response, 202, await service.dispatch(taskId, { selectedProvider: null, reason: stringField(body, "reason"), candidates: [], requestedActions: actions }));
    }
    case "execute": {
      const runner = requireExecutor(executor);
      const body = await readBody(request);
      const choice = purposeChoice(body.provider, body.model);
      const sessionId = optionalString(body, "sessionId");
      return json(response, 202, await runner.start(taskId, choice?.provider, choice?.model ?? undefined, sessionId, undefined, turnEditPolicy(body)));
    }
    case "messages": {
      const runner = requireExecutor(executor);
      const body = await readBody(request);
      const provider = optionalString(body, "provider");
      if (provider !== undefined && !isProviderName(provider)) throw new Error("Provedor invalido.");
      return json(response, 202, await runner.continueTask(taskId, stringField(body, "prompt"), provider, optionalString(body, "model"), turnEditPolicy(body)));
    }
    case "resume": {
      const runner = requireExecutor(executor);
      return json(response, 202, await runner.resume(taskId, turnEditPolicy(await readBody(request))));
    }
    case "pin": {
      const body = await readBody(request);
      if (typeof body.pinned !== "boolean") throw new Error("Campo obrigatorio: pinned");
      return json(response, 200, service.pinTask(taskId, body.pinned));
    }
    case "delete":
      await readBody(request);
      service.deleteTask(taskId);
      return json(response, 200, { deleted: taskId });
    default:
      await readBody(request);
      return json(response, 200, await service.removeTaskWorktrees(taskId));
  }
}

async function createTask({ service, executor, areas, request, response }: RouteContext): Promise<boolean> {
  const body = await readBody(request);
  const areaId = body.areaId === undefined ? undefined : stringField(body, "areaId");
  const projectId = stringField(body, "projectId");
  const areaContext = areaId === undefined ? undefined : getAreaTaskContext(areas, projectId, areaId, body);
  const classification = taskClassification(body);
  const targetDirectoryId = optionalString(body, "targetDirectoryId");
  const directoryIds = optionalArrayOfStrings(body.directoryIds, "directoryIds");
  // The operator picked these folders themselves in the form: several folders need no second approval.
  const scopeConfirmed = body.scopeConfirmed === true;
  const input = { projectId, ...(areaId === undefined ? {} : { areaId }), title: stringField(body, "title"), prompt: stringField(body, "prompt") + (areaContext ?? ""), ...classification,
    ...(targetDirectoryId ? { targetDirectoryId } : {}), ...(directoryIds ? { directoryIds } : {}), ...(scopeConfirmed ? { scopeConfirmed } : {}), ...taskGuidance(body) };
  // "Criar e executar": the same task, started right away with the chosen agent (or Automático).
  const execute = executeOptions(body.execute);
  if (!execute) return json(response, 201, service.createTask(input));
  const result = await requireExecutor(executor).createAndStart(input, execute);
  return json(response, 201, { ...result.task, ...(result.executionError ? { executionError: result.executionError } : {}) });
}

/** The same request with several agents, and the choice of one attempt. */
export async function routeComparisons({ service, executor, request, response, method, url }: RouteContext): Promise<boolean> {
  if (method === "POST" && url.pathname === "/api/control-room/comparisons") {
    const runner = requireExecutor(executor);
    const body = await readBody(request);
    rejectAreaTask(body);
    const classification = taskClassification(body);
    const providers = arrayOfStrings(body.providers, "providers");
    if (providers.length < 2 || providers.length > 3 || !providers.every(isProviderName)) throw new Error("Informe de dois a tres provedores validos para comparar.");
    const targetDirectoryId = optionalString(body, "targetDirectoryId");
    return json(response, 202, await runner.startComparison({ projectId: stringField(body, "projectId"), title: stringField(body, "title"), prompt: stringField(body, "prompt"),
      ...classification, ...(targetDirectoryId ? { targetDirectoryId, directoryIds: [targetDirectoryId] } : {}), ...taskGuidance(body) }, providers));
  }
  const match = /^\/api\/control-room\/comparisons\/([^/]+)(\/choose)?$/.exec(url.pathname);
  if (!match?.[1]) return false;
  const comparisonId = decodeURIComponent(match[1]);
  if (method === "GET" && !match[2]) return json(response, 200, service.listComparison(comparisonId));
  if (method !== "POST" || !match[2]) return false;
  const taskId = stringField(await readBody(request), "taskId");
  if (service.getTask(taskId)?.comparisonId !== comparisonId) throw new Error("A tarefa nao pertence a esta comparacao.");
  service.chooseComparisonAttempt(taskId);
  return json(response, 200, service.listComparison(comparisonId));
}

function requireExecutor(executor: ControlRoomTaskExecutor | undefined): ControlRoomTaskExecutor {
  if (!executor) throw new Error("Executor de provedores nao configurado neste host local.");
  return executor;
}
