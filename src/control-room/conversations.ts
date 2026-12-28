import { supportsAreaExecution, type ProviderDescriptor } from "../core/contracts.js";
import type { ControlRoomService } from "../core/control-room-service.js";
import { ConversationService, type ConversationServiceDeps } from "../core/conversation-service.js";
import type { ConversationAgent, ConversationStore, CoordinatorCatalog, ConversationWorkspace } from "../core/conversations.js";
import type { ProviderRegistry } from "../core/provider-registry.js";
import { resolvePurpose, validatePurposeChoice } from "../core/purpose-defaults.js";
import type { ControlRoomTaskExecutor } from "./task-executor.js";
import { projectBriefContext, readProjectBriefSelection } from "../core/project-brief.js";
import { SkillCatalog } from "../core/skill-catalog.js";
import { TaskFileExplorer } from "./file-explorer.js";
import { resolveChatReferences } from "./chat-references.js";
import { ProjectAreas } from "./project-areas.js";

/**
 * Host wiring of the main chat: the catalog the coordinator may choose from (registered projects and
 * the enabled implementer agents) and the folders a read-only chat may read.
 */
export function createConversationService(store: ConversationStore, service: ControlRoomService, registry: ProviderRegistry, agent: ConversationAgent, executor?: ControlRoomTaskExecutor, groupDemo?: ConversationServiceDeps["groupDemo"], groupLive?: ConversationServiceDeps["groupLive"], groupAcp?: ConversationServiceDeps["groupAcp"]): ConversationService {
  return new ConversationService(store, agent, {
    catalog: () => conversationCatalog(service, registry),
    ...(groupDemo ? { groupDemo } : {}),
    ...(groupLive ? { groupLive } : {}),
    ...(groupAcp ? { groupAcp } : {}),
    codeModel: () => registry.preferences("claude").defaultModel,
    codeChoice: (projectId, explicit) => {
      const choice = resolvePurpose(service.store, projectId, "conversation", explicit);
      // The Code host has one conversation adapter, including when its model is automatic.
      validatePurposeChoice("conversation", choice && choice.provider !== "auto" ? choice : { provider: "claude", model: null }, registry);
      return choice;
    },
    workspace: (projectId) => conversationWorkspace(service, projectId),
    areas: new ProjectAreas(service),
    areaAgents: () => implementers(registry).filter(supportsAreaExecution).map(({ id, label }) => ({ id, label })),
    briefContext: (projectId, revision) => {
      const brief = readProjectBriefSelection(service.store, projectId, revision);
      return { context: projectBriefContext(brief), sourceTaskIds: brief.sourceTaskIds };
    },
    resolveReferences: (input, projectId) => resolveChatReferences(input, projectId, { explorer: new TaskFileExplorer(service), catalog: new SkillCatalog(service.store) }),
    // Only projects the operator set to "Delegar sem perguntar"; the rest stay as cards.
    ...(executor ? { autoDelegate: async (_conversation, proposals) => {
      const started: Array<{ proposalId: string; taskId: string }> = [];
      for (const proposal of proposals) {
        if (proposal.areaId !== undefined || !service.getProject(proposal.projectId)?.autoDelegate) continue;
        const result = await executor.createAndStart({ projectId: proposal.projectId, targetDirectoryId: proposal.targetDirectoryId, directoryIds: proposal.directoryIds,
          title: proposal.title, prompt: proposal.prompt, scopeConfirmed: true }, proposal.agent === "auto" ? {} : { provider: proposal.agent }).catch(() => null);
        if (result) started.push({ proposalId: proposal.id, taskId: result.task.id });
      }
      return started;
    } } satisfies Pick<ConversationServiceDeps, "autoDelegate"> : {})
  });
}

export function conversationCatalog(service: ControlRoomService, registry: ProviderRegistry): CoordinatorCatalog {
  return {
    projects: service.store.listProjects().map((project) => ({ id: project.id, name: project.name,
      directories: project.directories.map((directory) => ({ id: directory.id, name: directory.name, path: directory.path, isGitRepository: directory.isGitRepository })) })),
    agents: implementers(registry).map(({ id, label }) => ({ id, label }))
  };
}

/** Enabled providers that may implement tasks. */
function implementers(registry: ProviderRegistry): ProviderDescriptor[] {
  return registry.list().map(({ descriptor }) => descriptor).filter(({ id, roles }) => roles.implementer && registry.preferences(id).enabled);
}

/** The pinned project's folders, or every registered folder when the chat is not tied to a project. */
export function conversationWorkspace(service: ControlRoomService, projectId: string | null): ConversationWorkspace | null {
  const projects = service.store.listProjects().filter((project) => !projectId || project.id === projectId);
  const paths = [...new Set(projects.flatMap((project) => project.directories.map((directory) => directory.path)))];
  if (!paths.length) return null;
  return { cwd: paths[0]!, additionalDirectories: paths.slice(1) };
}
