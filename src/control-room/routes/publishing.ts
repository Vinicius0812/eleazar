import { outboundActionKinds, type OutboundActionKind, type TaskOutboundAction } from "../../core/control-room.js";
import type { OutboundActionService } from "../../core/outbound-actions.js";
import type { PullRequestService } from "../../core/pull-requests.js";
import { purposeChoice } from "../../core/purpose-defaults.js";
import { arrayOfStrings, json, optionalString, readBody, stringField } from "../http.js";
import type { RouteContext } from "./context.js";

/** Commit, push and pull request of a task. Nothing leaves the computer without the operator's decision. */
export async function routePublishing({ actions, pullRequests, suggestions, request, response, method, url }: RouteContext): Promise<boolean> {
  const commitFilesMatch = /^\/api\/control-room\/tasks\/([^/]+)\/commit-files$/.exec(url.pathname);
  if (method === "GET" && commitFilesMatch?.[1] && actions) {
    return json(response, 200, await actions.worktreeCommitFiles(decodeURIComponent(commitFilesMatch[1])));
  }
  const suggestionMatch = /^\/api\/control-room\/tasks\/([^/]+)\/commit-suggestion$/.exec(url.pathname);
  if (method === "POST" && suggestionMatch?.[1]) {
    const body = await readBody(request, 1_024);
    if (!suggestions) throw new Error("Sugestões não configuradas neste host. Continue manualmente.");
    return json(response, 200, await suggestions.suggest(decodeURIComponent(suggestionMatch[1]), purposeChoice(body.provider, body.model)));
  }
  const directMatch = /^\/api\/control-room\/tasks\/([^/]+)\/direct-publishing$/.exec(url.pathname);
  if (method === "GET" && directMatch?.[1]) {
    return json(response, 200, await requireActions(actions).directDirectories(decodeURIComponent(directMatch[1])));
  }
  const actionsMatch = /^\/api\/control-room\/tasks\/([^/]+)\/actions$/.exec(url.pathname);
  if (actionsMatch?.[1] && (method === "GET" || method === "POST")) {
    const outbound = requireActions(actions);
    const taskId = decodeURIComponent(actionsMatch[1]);
    if (method === "GET") return json(response, 200, outbound.list(taskId));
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
    if (body.confirmed !== true) return json(response, 201, await outbound.request(taskId, input));
    const done = await outbound.requestAndRun(taskId, input);
    await refreshAfter(done, pullRequests);
    return json(response, 201, done);
  }
  const decisionMatch = /^\/api\/control-room\/actions\/([^/]+)\/decision$/.exec(url.pathname);
  if (method === "POST" && decisionMatch?.[1]) {
    const outbound = requireActions(actions);
    const decision = stringField(await readBody(request), "decision");
    if (decision !== "approve" && decision !== "reject") throw new Error("Decisao invalida.");
    const decided = await outbound.decide(decodeURIComponent(decisionMatch[1]), decision);
    await refreshAfter(decided, pullRequests);
    return json(response, 200, decided);
  }
  const refreshMatch = /^\/api\/control-room\/(?:tasks\/([^/]+)\/)?pull-requests\/refresh$/.exec(url.pathname);
  if (method !== "POST" || !refreshMatch) return false;
  if (!pullRequests) throw new Error("Consulta de pull requests nao configurada neste host local.");
  await readBody(request);
  return json(response, 200, refreshMatch[1] ? await pullRequests.refresh(decodeURIComponent(refreshMatch[1])) : await pullRequests.refreshAll());
}

/** A push or a new pull request changes what the forge reports; pick it up right away. */
async function refreshAfter(action: TaskOutboundAction, pullRequests: PullRequestService | undefined): Promise<void> {
  if (pullRequests && action.status === "completed" && action.kind !== "commit") await pullRequests.refresh(action.taskId).catch(() => undefined);
}

function requireActions(actions: OutboundActionService | undefined): OutboundActionService {
  if (!actions) throw new Error("Acoes de saida nao configuradas neste host local.");
  return actions;
}
