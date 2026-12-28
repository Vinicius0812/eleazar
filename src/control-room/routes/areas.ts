import { conflict } from "../../core/errors.js";
import { areaTaskDiff } from "../area-task-review.js";
import { previewBrainContext } from "../brain-context-preview.js";
import { json, readBody, stringField } from "../http.js";
import type { RouteContext } from "./context.js";

/** State of every Area, archived ones included, and the operator's way out of an unavailable one. */
export async function routeAreaMaintenance({ areas, conversations, coordinations, request, response, method, url }: RouteContext): Promise<boolean> {
  const match = /^\/api\/control-room\/projects\/([^/]+)\/(?:areas-status|areas\/([^/]+)\/(relink|archive))$/.exec(url.pathname);
  if (!match?.[1]) return false;
  const projectId = decodeURIComponent(match[1]);
  if (!match[2]) return method === "GET" && json(response, 200, areas.overview(projectId));
  if (method !== "POST") return false;
  const areaId = decodeURIComponent(match[2]);
  const body = await readBody(request);
  if (Object.entries(body).some(([key, value]) => match[3] === "archive" || (key !== "path" && key !== "directoryId") || typeof value !== "string" || !value)) {
    throw new Error("Informe somente a pasta da Área.");
  }
  if (conversations?.list(undefined, areaId).some(({ id }) => conversations.isActive(id) || coordinations?.isActive(id))) {
    throw conflict("Há uma conversa em andamento nesta Área. Aguarde ou cancele antes de continuar.");
  }
  return json(response, 200, match[3] === "archive" ? areas.archive(projectId, areaId) : areas.relink(projectId, areaId, body as { path?: string; directoryId?: string }));
}

/** Areas of a project, their files and tasks, and the review of what an Area task changed. */
export async function routeAreas({ service, areas, request, response, method, url }: RouteContext): Promise<boolean> {
  const review = /^\/api\/control-room\/tasks\/([^/]+)\/area-review\/([^/]+)\/([^/]+)$/.exec(url.pathname);
  if (method === "GET" && review?.[1] && review[2] && review[3]) {
    return json(response, 200, await areaTaskDiff(service, decodeURIComponent(review[1]), decodeURIComponent(review[2]), decodeURIComponent(review[3])));
  }
  const areaTasks = /^\/api\/control-room\/projects\/([^/]+)\/areas\/([^/]+)\/tasks$/.exec(url.pathname);
  if (method === "GET" && areaTasks?.[1] && areaTasks[2]) {
    const projectId = decodeURIComponent(areaTasks[1]);
    const areaId = decodeURIComponent(areaTasks[2]);
    areas.require(projectId, areaId);
    const tasks = service.listTasks(projectId).filter((task) => task.areaId === areaId);
    return json(response, 200, { tasks, runs: service.store.listLatestExecutions(tasks.map((task) => task.id)) });
  }
  const brainPreview = /^\/api\/control-room\/projects\/([^/]+)\/areas\/([^/]+)\/brain-preview$/.exec(url.pathname);
  if (method === "POST" && brainPreview?.[1] && brainPreview[2]) {
    const body = await readBody(request, 16_384);
    if (Object.keys(body).length !== 1 || !Object.hasOwn(body, "references")) throw new Error("Informe somente referências selecionadas.");
    response.setHeader("cache-control", "no-store");
    return json(response, 200, previewBrainContext(areas, decodeURIComponent(brainPreview[1]), decodeURIComponent(brainPreview[2]), body.references));
  }
  const projectAreas = /^\/api\/control-room\/projects\/([^/]+)\/areas(?:\/([^/]+)\/files)?$/.exec(url.pathname);
  if (!projectAreas?.[1]) return false;
  const projectId = decodeURIComponent(projectAreas[1]);
  if (method === "GET") return json(response, 200, projectAreas[2] ? await areas.files(projectId,
    decodeURIComponent(projectAreas[2]), url.searchParams.get("path") ?? "", url.searchParams.get("q") ?? undefined) : areas.list(projectId));
  if (method !== "POST" || projectAreas[2]) return false;
  const body = await readBody(request);
  return json(response, 201, areas.create(projectId, stringField(body, "directoryId"),
    typeof body.path === "string" ? body.path : "", stringField(body, "name")));
}

/**
 * Runs before every route that is not about Areas: an `areaId` is only accepted where the route
 * confines the request to it, and the general task routes never reach an Area task.
 */
export function assertAreaBoundary({ service, method, url }: RouteContext): void {
  const areaProjectRoute = /^\/api\/control-room\/projects\/[^/]+\/(?:files(?:\/.*)?|changes|edit-suggestion|git-history|git\/(?:suggest|preview|confirm|pr))$/.test(url.pathname);
  if (url.searchParams.has("areaId") && !(method === "GET" && url.pathname === "/api/control-room/tasks") &&
    url.pathname !== "/api/control-room/autonomy" && !areaProjectRoute) {
    throw new Error("Use a rota de arquivos ou conversas da Área.");
  }
  const areaTaskRoute = /^\/api\/control-room\/tasks\/([^/]+)\/(?:files(?:\/.*)?|changes|actions|direct-publishing|commit-files|commit-suggestion|edit-suggestion|pull-requests\/refresh|dispatch)$/.exec(url.pathname);
  if (areaTaskRoute?.[1] && service.getTask(decodeURIComponent(areaTaskRoute[1]))?.areaId !== undefined) {
    throw conflict("Esta operação ainda não está disponível para tarefas de Área.");
  }
}

/** The Area named in the query, already checked against the project. */
export function areaInQuery({ areas, url }: Pick<RouteContext, "areas" | "url">, projectId: string): string | undefined {
  const ids = url.searchParams.getAll("areaId");
  if (ids.length > 1 || ids[0] === "") throw new Error("Informe somente uma Área válida.");
  if (!ids[0]) return undefined;
  areas.require(projectId, ids[0]);
  return ids[0];
}
