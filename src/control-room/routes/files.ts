import { purposeChoice } from "../../core/purpose-defaults.js";
import { maxPreviewBytes, type ExplorerScope } from "../file-explorer.js";
import { json, readBody, stringField } from "../http.js";
import { areaInQuery } from "./areas.js";
import type { RouteContext } from "./context.js";

/** Every byte of the largest editable file may need a JSON escape. */
const maxFileBody = maxPreviewBytes * 6 + 1_024;

/** Explorer and editor over a task's folder (its worktree, or the project folder when it runs in place) or the project's own folders. */
export async function routeFiles(context: RouteContext): Promise<boolean> {
  return await suggestEdit(context) || await taskFiles(context) || await projectFiles(context);
}

async function suggestEdit(context: RouteContext): Promise<boolean> {
  const { service, explorer, suggestions, request, response, method, url } = context;
  const match = /^\/api\/control-room\/(projects|tasks)\/([^/]+)\/edit-suggestion$/.exec(url.pathname);
  if (method !== "POST" || !match?.[2]) return false;
  if (!suggestions) throw new Error("Sugestões não configuradas neste host. Continue manualmente.");
  const id = decodeURIComponent(match[2]);
  const body = await readBody(request, 150_000);
  const areaId = match[1] === "projects" ? areaInQuery(context, id) : undefined;
  const scope = match[1] === "projects" ? { projectId: id, ...(areaId ? { areaId, reviewed: body.reviewed === true } : {}) } : id;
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

async function taskFiles({ explorer, request, response, method, url }: RouteContext): Promise<boolean> {
  const match = /^\/api\/control-room\/tasks\/([^/]+)\/(files\/roots|files\/content|files\/search|files|changes)$/.exec(url.pathname);
  if (!match?.[1] || !match[2]) return false;
  const taskId = decodeURIComponent(match[1]);
  if (method === "POST" && match[2] === "files/content") {
    const body = await readBody(request, maxFileBody);
    if (typeof body.content !== "string" || typeof body.path !== "string") throw new Error("Informe o caminho e o conteúdo do arquivo.");
    return json(response, 200, await explorer.save(taskId, stringField(body, "directoryId"), body.path, { content: body.content, revision: stringField(body, "revision") }));
  }
  if (method !== "GET") return false;
  if (match[2] === "files/roots") return json(response, 200, explorer.roots(taskId));
  return json(response, 200, await explore({ explorer, url }, taskId, directoryInQuery(url), match[2]));
}

async function projectFiles(context: RouteContext): Promise<boolean> {
  const { explorer, projectGit, request, response, method, url } = context;
  const match = /^\/api\/control-room\/projects\/([^/]+)\/(files\/roots|files\/content|files\/search|files|changes|git-history)$/.exec(url.pathname);
  if (!match?.[1] || !match[2]) return false;
  const projectId = decodeURIComponent(match[1]);
  if (method === "POST" && match[2] === "files/content") {
    const body = await readBody(request, maxFileBody);
    if (typeof body.content !== "string" || typeof body.path !== "string") throw new Error("Informe o caminho e o conteúdo do arquivo.");
    const areaId = areaInQuery(context, projectId);
    const revision = areaId && body.revision === null ? null : stringField(body, "revision");
    return json(response, 200, await explorer.save({ projectId, ...(areaId ? { areaId, reviewed: body.reviewed === true } : {}) },
      stringField(body, "directoryId"), body.path, { content: body.content, revision }));
  }
  if (method !== "GET") return false;
  const areaId = areaInQuery(context, projectId);
  const scope = { projectId, ...(areaId ? { areaId, reviewed: url.searchParams.get("reviewed") === "true" } : {}) };
  if (match[2] === "files/roots") return json(response, 200, areaId ? explorer.areaRoots(projectId, areaId) : explorer.projectRoots(projectId));
  const directoryId = directoryInQuery(url);
  if (match[2] === "git-history") return json(response, 200, areaId
    ? await projectGit.history(projectId, directoryId, areaId) : await explorer.gitHistory(projectId, directoryId));
  return json(response, 200, await explore(context, scope, directoryId, match[2]));
}

/** The reads a task and a project have in common. */
async function explore({ explorer, url }: Pick<RouteContext, "explorer" | "url">, scope: ExplorerScope, directoryId: string, view: string): Promise<unknown> {
  const path = url.searchParams.get("path") ?? "";
  if (view === "files") return explorer.list(scope, directoryId, path);
  if (view === "changes") return explorer.changes(scope, directoryId);
  if (view === "files/search") return explorer.search(scope, directoryId, (url.searchParams.get("q") ?? "").slice(0, 200));
  return explorer.file(scope, directoryId, path);
}

function directoryInQuery(url: URL): string {
  const directoryId = url.searchParams.get("directoryId");
  if (!directoryId) throw new Error("Informe directoryId.");
  return directoryId;
}
