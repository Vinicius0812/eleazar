import { createServer, type Server } from "node:http";

import { controlRoomInstanceHeader, controlRoomProtocolHeader } from "../core/control-room-host.js";
import type { ControlRoomService } from "../core/control-room-service.js";
import type { ConversationService } from "../core/conversation-service.js";
import type { CoordinationService } from "../core/coordination-service.js";
import type { OutboundActionService } from "../core/outbound-actions.js";
import type { PullRequestService } from "../core/pull-requests.js";
import type { CommitSuggestionService } from "./commit-suggestion.js";
import { TaskFileExplorer } from "./file-explorer.js";
import { HostMaintenance } from "./host-maintenance.js";
import { errorReply, json, readBody } from "./http.js";
import { assertJsonMutation, assertSafeLocalRequest, setLocalCors } from "./local-request.js";
import { pickPath } from "./path-dialog.js";
import { ProjectAreas } from "./project-areas.js";
import { ProjectGit } from "./project-git.js";
import type { ProjectTerminals } from "./project-terminal.js";
import type { ProviderStatusService } from "./provider-status.js";
import { assertAreaBoundary, routeAreaMaintenance, routeAreas } from "./routes/areas.js";
import { routeAutomations } from "./routes/automations.js";
import { routeCatalog } from "./routes/catalog.js";
import type { ControlRoomApiServices, RouteContext, RouteHandler } from "./routes/context.js";
import { routeConversations } from "./routes/conversations.js";
import { routeCoordinations } from "./routes/coordinations.js";
import { routeExecutions } from "./routes/executions.js";
import { routeFiles } from "./routes/files.js";
import { routeGoalDelivery } from "./routes/goal-delivery.js";
import { routeGoalExecution } from "./routes/goal-execution.js";
import { routeGoalPlans } from "./routes/goal-plans.js";
import { routeGoals } from "./routes/goals.js";
import { routeConsumption, routeConsumptionCenter, routeConsumptionPlan, routeRoutingIntelligence, routeUsageHistory } from "./routes/insights.js";
import { routeMemories, routeProjectGit, routeProjects } from "./routes/projects.js";
import { routeProviders } from "./routes/providers.js";
import { routePublishing } from "./routes/publishing.js";
import { routeSettings } from "./routes/settings.js";
import { routeComparisons, routeTasks, routeTemplates } from "./routes/tasks.js";
import { routeTerminals } from "./routes/terminals.js";
import type { ControlRoomTaskExecutor } from "./task-executor.js";

export type { ControlRoomApiServices } from "./routes/context.js";

/** These check `areaId` themselves, each in its own way, so they come before `assertAreaBoundary`. */
const areaAwareRoutes: readonly RouteHandler[] = [
  routeUsageHistory, routeConsumptionCenter, routeRoutingIntelligence, routeAreaMaintenance, routeMemories, routeCoordinations, routeConversations, routeAreas
];
/** No two of these answer the same address, so their order does not matter. */
const generalRoutes: readonly RouteHandler[] = [
  routeExecutions, routeSettings, routeProviders, routeFiles, routeTemplates, routeCatalog, routeTerminals,
  routeProjectGit, routeProjects, routeTasks, routeComparisons, routePublishing, routeAutomations, routeGoals, routeGoalPlans, routeGoalExecution, routeGoalDelivery, routeConsumption, routeConsumptionPlan
];

/** A small, local JSON API for the Control Room UI. Each domain lives in its own module under `routes/`. */
export function createControlRoomApi({ explorer: configuredExplorer, host = new HostMaintenance(), ...services }: ControlRoomApiServices): Server {
  const { service, suggestions } = services;
  const explorer = configuredExplorer ?? new TaskFileExplorer(service);
  const areas = new ProjectAreas(service);
  const projectGit = new ProjectGit(service.store, explorer, suggestions, areas);
  return createServer(async (request, response) => {
    try {
      assertSafeLocalRequest(request);
      setLocalCors(response, request.headers.origin);
      const method = request.method ?? "GET";
      const url = new URL(request.url ?? "/", "http://127.0.0.1");
      const path = url.pathname;
      if (method === "OPTIONS") {
        response.writeHead(204, { "access-control-allow-methods": "GET, POST, OPTIONS",
          "access-control-allow-headers": `content-type, last-event-id, ${controlRoomProtocolHeader}, ${controlRoomInstanceHeader}` });
        response.end();
        return;
      }
      const hostRoute = path.startsWith("/api/control-room/host/");
      if (method === "GET" && path === "/api/control-room/host/status") {
        response.setHeader("cache-control", "no-store");
        json(response, 200, host.info());
        return;
      }
      const version = request.headers[controlRoomProtocolHeader];
      const instance = request.headers[controlRoomInstanceHeader];
      if ((hostRoute || version !== undefined || instance !== undefined) && !host.matches(version, instance)) {
        json(response, 409, { error: "O servidor local mudou. Consulte o diagnóstico antes de continuar." });
        return;
      }
      if (method !== "GET" && method !== "HEAD") assertJsonMutation(request);
      if (method === "POST" && path === "/api/control-room/host/pick-path") {
        json(response, 200, await pickPath(await readBody(request, 8192)));
        return;
      }
      if (method === "POST" && path === "/api/control-room/host/backup") {
        json(response, 201, await host.backup());
        return;
      }
      if (method === "POST" && path === "/api/control-room/host/restart") {
        const restart = host.prepareRestart();
        response.once("finish", restart);
        response.once("close", () => { if (!response.writableFinished) restart(); });
        json(response, 202, { restarting: true });
        return;
      }
      await host.request(() => route({ ...services, explorer, areas, projectGit, request, response, method, url }));
    } catch (error) {
      const { status, message } = errorReply(error);
      if (response.headersSent) {
        // A stream already started: closing it runs its cleanup, and the client reconnects from the last event it received.
        console.error("Resposta interrompida:", message);
        response.destroy();
        return;
      }
      json(response, status, { error: message });
    }
  });
}

async function route(context: RouteContext): Promise<void> {
  for (const handle of areaAwareRoutes) if (await handle(context)) return;
  assertAreaBoundary(context);
  for (const handle of generalRoutes) if (await handle(context)) return;
  json(context.response, 404, { error: "Rota nao encontrada." });
}

/**
 * Positional form kept for existing callers of the package.
 * @deprecated Use `createControlRoomApi`, which names each service.
 */
export function createControlRoomServer(service: ControlRoomService, executor?: ControlRoomTaskExecutor, providers?: ProviderStatusService, actions?: OutboundActionService, pullRequests?: PullRequestService, explorer?: TaskFileExplorer, terminals?: ProjectTerminals, suggestions?: CommitSuggestionService, conversations?: ConversationService, host?: HostMaintenance, coordinations?: CoordinationService): Server {
  return createControlRoomApi({ service, executor, providers, actions, pullRequests, explorer, terminals, suggestions, conversations, host, coordinations });
}
