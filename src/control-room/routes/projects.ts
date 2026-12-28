import type { ProjectIsolation } from "../../core/control-room.js";
import { statusError } from "../../core/errors.js";
import { getProjectBrief, saveProjectBrief } from "../../core/project-brief.js";
import { listProjectMemories, memoryHistory, saveProjectMemory, usableMemories } from "../../core/project-memory.js";
import { purposeChoice } from "../../core/purpose-defaults.js";
import { arrayOfStrings, json, optionalString, readBody, stringField } from "../http.js";
import { isDirectGroupUi } from "../local-request.js";
import { findProjectIcon } from "../project-icon.js";
import { areaInQuery } from "./areas.js";
import type { RouteContext } from "./context.js";

/** Registered projects: folders, settings, icon and reviewed notes. */
export async function routeProjects({ service, request, response, method, url }: RouteContext): Promise<boolean> {
  if (url.pathname === "/api/control-room/projects") {
    if (method === "GET") return json(response, 200, service.store.listProjects());
    if (method !== "POST") return false;
    const body = await readBody(request);
    const directories = optionalDirectories(body.directories);
    const isolation = optionalString(body, "isolation");
    return json(response, 201, service.registerProject({
      name: stringField(body, "name"),
      ...(isolation ? { isolation: isolation as ProjectIsolation } : {}),
      ...(directories ? { directories } : { path: stringField(body, "path") })
    }));
  }
  const match = /^\/api\/control-room\/projects\/([^/]+)\/(icon|brief|update|settings)$/.exec(url.pathname);
  if (!match?.[1]) return false;
  const projectId = decodeURIComponent(match[1]);
  if (match[2] === "brief") {
    if (method === "GET") return json(response, 200, getProjectBrief(service.store, projectId));
    return method === "POST" && json(response, 200, saveProjectBrief(service.store, projectId, await readBody(request, 64_000)));
  }
  if (match[2] === "icon") {
    if (method !== "GET") return false;
    const project = service.getProject(projectId);
    if (!project) throw statusError("Projeto local nao encontrado.", 404);
    const icon = await findProjectIcon(project);
    if (!icon) throw statusError("O projeto nao tem favicon.", 404);
    // Served only as an image: nothing in an SVG may run if the address is opened directly.
    response.writeHead(200, { "content-type": icon.contentType, "cache-control": "max-age=300", "x-content-type-options": "nosniff",
      "content-security-policy": "default-src 'none'; style-src 'unsafe-inline'; sandbox" });
    response.end(icon.body);
    return true;
  }
  if (method !== "POST") return false;
  const body = await readBody(request);
  if (match[2] === "update") {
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
    return json(response, 200, service.updateProject(projectId, { name: stringField(body, "name"), directories,
      ...(isolation ? { isolation: isolation as ProjectIsolation } : {}) }));
  }
  if (body.autoDelegate !== undefined && typeof body.autoDelegate !== "boolean") throw new Error("Campo invalido: autoDelegate");
  const isolation = optionalString(body, "isolation");
  if (!isolation && body.autoDelegate === undefined) throw new Error("Informe isolation ou autoDelegate.");
  let project = isolation ? service.setProjectIsolation(projectId, isolation as ProjectIsolation) : null;
  if (typeof body.autoDelegate === "boolean") project = service.setProjectAutoDelegate(projectId, body.autoDelegate);
  return json(response, 200, project);
}

/** Commit, push and pull request of a project folder, or of one Area, without a task. */
export async function routeProjectGit(context: RouteContext): Promise<boolean> {
  const { projectGit, request, response, method, url } = context;
  const match = /^\/api\/control-room\/projects\/([^/]+)\/git\/(suggest|preview|confirm|pr)$/.exec(url.pathname);
  if (method !== "POST" || !match?.[1]) return false;
  const projectId = decodeURIComponent(match[1]);
  const areaId = areaInQuery(context, projectId);
  const body = await readBody(request);
  const directoryId = stringField(body, "directoryId");
  if (match[2] === "pr") return json(response, 200, await projectGit.pullRequest(projectId, directoryId, areaId));
  if (match[2] === "confirm") return json(response, 200, await projectGit.confirm(projectId, directoryId, stringField(body, "id"), areaId));
  const files = arrayOfStrings(body.files ?? [], "files");
  if (match[2] === "suggest") return json(response, 200, await projectGit.suggest(projectId, directoryId, files, optionalString(body, "context"), purposeChoice(body.provider, body.model), areaId));
  if (body.kind !== "commit" && body.kind !== "push") throw new Error("Escolha commit ou push.");
  return json(response, 200, await projectGit.preview(projectId, directoryId, body.kind, files, optionalString(body, "title"), optionalString(body, "body"), areaId));
}

/** Reviewable memories of a project. Only the direct local UI can edit, approve or discard them. */
export async function routeMemories({ service, areas, request, response, method, url }: RouteContext): Promise<boolean> {
  const match = /^\/api\/control-room\/projects\/([^/]+)\/memories(?:\/([^/]+))?$/.exec(url.pathname);
  if (!match?.[1]) return false;
  const projectId = decodeURIComponent(match[1]);
  const id = match[2] === undefined ? undefined : decodeURIComponent(match[2]);
  if (method === "GET") {
    response.setHeader("cache-control", "no-store");
    if (id !== undefined) return json(response, 200, memoryHistory(service.store, projectId, id));
    const areaIds = url.searchParams.getAll("areaId");
    const usable = url.searchParams.get("usable") === "true";
    if (areaIds.length > 1 || areaIds[0] === "" || (areaIds.length && !usable)) throw new Error("Filtro de memórias inválido.");
    if (areaIds[0]) areas.require(projectId, areaIds[0]);
    return json(response, 200, usable ? usableMemories(service.store, projectId, areaIds[0] ?? null) : listProjectMemories(service.store, projectId));
  }
  if (method !== "POST" || id === undefined) return json(response, 404, { error: "Rota nao encontrada." });
  const body = await readBody(request, 32_000);
  if (!isDirectGroupUi(request)) throw statusError("Use a interface local direta para revisar memórias.", 403);
  return json(response, 200, saveProjectMemory(service.store, projectId, id, body));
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
