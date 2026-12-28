import { isProviderName, supportsAreaExecution } from "../../core/contracts.js";
import { maxMessageBodyBytes } from "../../core/conversation-attachments.js";
import type { ConversationService } from "../../core/conversation-service.js";
import { conversationModes, type ConversationMode, type ConversationSpace } from "../../core/conversations.js";
import { conflict, statusError } from "../../core/errors.js";
import { SkillCatalog } from "../../core/skill-catalog.js";
import { resolveProposalChatReferences } from "../chat-references.js";
import { conversationEvents } from "../event-sources.js";
import { streamEvents } from "../event-stream.js";
import { json, optionalString, readBody, stringField, type JsonBody } from "../http.js";
import { isDirectGroupUi } from "../local-request.js";
import type { RouteContext } from "./context.js";
import { getAreaTaskContext, turnEditPolicy } from "./task-input.js";

/** Proposals being turned into tasks right now; a second click on Executar is refused. */
const startingProposals = new Set<string>();

/**
 * The main chat: conversations, messages (chat or coordinator), the replayable event stream and
 * the proposal cards. Returns false for any other path so the regular routes handle it.
 */
export async function routeConversations(context: RouteContext): Promise<boolean> {
  const { conversations, areas, coordinations, request, response, method, url } = context;
  if (!url.pathname.startsWith("/api/control-room/conversations") && !url.pathname.startsWith("/api/control-room/conversation-spaces/")) return false;
  if (!conversations) throw statusError("Chat nao configurado neste host local.", 404);
  if (method === "GET" && url.pathname === "/api/control-room/conversation-spaces/settings") {
    const space = url.searchParams.get("space");
    const discover = url.searchParams.get("discover") !== "false";
    return json(response, 200, space === null
      ? await Promise.all([conversations.settings("code", false), conversations.settings("chat", discover)])
      : await conversations.settings(conversationSpace(space), discover));
  }
  if (method === "GET" && url.pathname === "/api/control-room/conversation-spaces/group-chat") {
    return json(response, 200, await conversations.groupChatOptions(isDirectGroupUi(request)));
  }
  const spaceSettings = /^\/api\/control-room\/conversation-spaces\/([^/]+)\/settings$/.exec(url.pathname);
  if (method === "POST" && spaceSettings) {
    return json(response, 200, await conversations.saveSettings(conversationSpace(spaceSettings[1]), await readBody(request)));
  }
  if (url.pathname === "/api/control-room/conversations") {
    if (method === "GET") {
      const space = url.searchParams.get("space");
      const areaId = url.searchParams.get("areaId");
      if (areaId !== null) areas.require(url.searchParams.get("projectId") ?? "", areaId);
      return json(response, 200, conversations.list(space === null ? undefined : conversationSpace(space), areaId ?? undefined));
    }
    if (method === "POST") {
      const body = await readBody(request);
      const title = optionalString(body, "title"); const projectId = optionalString(body, "projectId");
      const areaId = body.areaId === undefined ? undefined : stringField(body, "areaId");
      return json(response, 201, conversations.create({ ...(title ? { title } : {}), ...(projectId ? { projectId } : {}),
        ...(areaId === undefined ? {} : { areaId }),
        ...(body.space === undefined ? {} : { space: conversationSpace(body.space) }) }));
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
  if (!match?.[1]) return json(response, 404, { error: "Rota nao encontrada." });
  const id = decodeURIComponent(match[1]);
  const action = match[2];
  if (method === "GET" && !action && !match[3] && !match[4]) return json(response, 200, conversations.get(id));
  if (method === "GET" && action === "events") { streamEvents(request, response, conversationEvents(conversations, id)); return true; }
  if (method !== "POST") return json(response, 404, { error: "Rota nao encontrada." });
  const body = await readBody(request, action === "messages/context" ? maxMessageBodyBytes : action === "messages/group" ? 150_000 : undefined);
  if (action === "messages/group") return json(response, 202, await conversations.sendGroup(id, body, isDirectGroupUi(request)));
  if (action === "messages" || action === "messages/context") {
    const mode = body.mode === undefined ? conversations.defaultMode(id) : body.mode;
    if (!conversationModes.includes(mode as ConversationMode)) throw new Error("Modo de conversa invalido.");
    return json(response, 202, await conversations.sendInput(id, typeof body.text === "string" ? body.text : "", mode as ConversationMode, body));
  }
  if (action === "cancel") {
    const messageId = body.messageId;
    if (messageId !== undefined && (typeof messageId !== "string" || !messageId)) throw statusError("Resposta inválida.", 400);
    conversations.cancel(id, messageId);
    return json(response, 200, conversations.get(id));
  }
  if (action === "delete") { coordinations?.assertIdle(id); conversations.delete(id); return json(response, 200, { deleted: id }); }
  if (match[3]) return json(response, 202, await conversations.redirectInput(id, decodeURIComponent(match[3])));
  const proposalId = decodeURIComponent(match[4] ?? "");
  if (match[5] === "dismiss") return json(response, 200, conversations.updateProposal(id, proposalId, { status: "dismissed" }));
  if (match[5] === "link") return linkProposal(context, conversations, id, proposalId, body);
  return executeProposal(context, conversations, id, proposalId, body);
}

/** "Ajustar": the operator created the task from the detailed form; the card then follows that task. */
function linkProposal({ service, response }: RouteContext, conversations: ConversationService, id: string, proposalId: string, body: JsonBody): true {
  const taskId = stringField(body, "taskId");
  const task = service.getTask(taskId);
  const { proposal } = conversations.proposal(id, proposalId);
  if (!task) throw statusError("Tarefa nao encontrada.", 404);
  if (task.areaId !== proposal.areaId || (proposal.areaId !== undefined && task.projectId !== proposal.projectId)) {
    throw conflict("A tarefa não pertence ao escopo desta proposta.");
  }
  return json(response, 200, conversations.updateProposal(id, proposalId, { status: "executed", taskId }));
}

/** Executar: the same action as "Criar e executar", with the folders the operator just confirmed on the card. */
async function executeProposal({ service, executor, explorer, areas, response }: RouteContext, conversations: ConversationService, id: string, proposalId: string, body: JsonBody): Promise<true> {
  if (!executor) throw new Error("Executor de provedores nao configurado neste host local.");
  if (startingProposals.has(proposalId)) throw conflict("Esta proposta ja esta sendo executada.");
  const { proposal } = conversations.proposal(id, proposalId);
  if (proposal.status !== "proposed") throw conflict("Esta proposta nao esta mais disponivel.");
  const provider = optionalString(body, "provider") ?? proposal.agent;
  if (provider !== "auto" && !isProviderName(provider)) throw new Error("Provedor invalido.");
  if (proposal.areaId !== undefined && (Object.hasOwn(body, "imageIds") ||
    provider !== "auto" && !supportsAreaExecution(executor.registry.get(provider)?.descriptor))) {
    throw conflict("Propostas de Área exigem um provedor ACP compatível, sem anexos.");
  }
  const images = conversations.proposalImages(id, proposal, body.imageIds);
  if (images.length && (!optionalString(body, "provider") || provider === "auto")) {
    throw statusError("Escolha qual provedor receberá as imagens.", 400);
  }
  const model = optionalString(body, "model");
  startingProposals.add(proposalId);
  try {
    const refs = proposal.areaId === undefined && proposal.references?.length
      ? await resolveProposalChatReferences(proposal.references, proposal, { explorer, catalog: new SkillCatalog(service.store) }) : null;
    const areaContext = proposal.areaId === undefined ? undefined : getAreaTaskContext(areas, proposal.projectId, proposal.areaId,
      { references: proposal.references });
    const pathPrompt = refs?.paths.length ? `\n\nReferências confirmadas (caminhos relativos às pastas identificadas):\n${JSON.stringify(refs.paths)}` : "";
    const result = await executor.createAndStart({ projectId: proposal.projectId, ...(proposal.areaId === undefined ? {} : { areaId: proposal.areaId }), targetDirectoryId: proposal.targetDirectoryId, directoryIds: proposal.directoryIds,
      title: proposal.title, prompt: proposal.prompt + (areaContext ?? pathPrompt), scopeConfirmed: true,
      ...(refs?.agentProfileId ? { agentProfileId: refs.agentProfileId, profileGuidanceOnly: true as const } : {}),
      ...(refs?.skillIds?.length ? { skillIds: refs.skillIds } : {}) },
      { ...(provider === "auto" && body.provider === undefined ? {} : { provider }), ...(model ? { model } : {}), ...(images.length ? { images } : {}), editPolicy: turnEditPolicy(body) });
    const message = conversations.updateProposal(id, proposalId, { status: "executed", taskId: result.task.id });
    return json(response, 201, { message, task: result.task, ...(result.executionError ? { executionError: result.executionError } : {}) });
  } finally {
    startingProposals.delete(proposalId);
  }
}

function conversationSpace(value: unknown): ConversationSpace {
  if (value === "code" || value === "chat") return value;
  throw statusError("Espaço de conversa inválido.", 400);
}
