import type { ControlRoomService } from "../core/control-room-service.js";
import { ConversationService } from "../core/conversation-service.js";
import type { ConversationAgent, ConversationStore, CoordinatorCatalog, ConversationWorkspace } from "../core/conversations.js";
import type { ProviderRegistry } from "../core/provider-registry.js";

/**
 * Host wiring of the main chat: the catalog the coordinator may choose from (registered projects and
 * the enabled implementer agents) and the folders a read-only chat may read.
 */
export function createConversationService(store: ConversationStore, service: ControlRoomService, registry: ProviderRegistry, agent: ConversationAgent): ConversationService {
  return new ConversationService(store, agent, {
    catalog: () => conversationCatalog(service, registry),
    workspace: (projectId) => conversationWorkspace(service, projectId)
  });
}

export function conversationCatalog(service: ControlRoomService, registry: ProviderRegistry): CoordinatorCatalog {
  return {
    projects: service.store.listProjects().map((project) => ({ id: project.id, name: project.name,
      directories: project.directories.map((directory) => ({ id: directory.id, name: directory.name, path: directory.path, isGitRepository: directory.isGitRepository })) })),
    agents: registry.list().filter((entry) => entry.descriptor.roles.implementer && registry.preferences(entry.descriptor.id).enabled)
      .map((entry) => ({ id: entry.descriptor.id, label: entry.descriptor.label }))
  };
}

/** The pinned project's folders, or every registered folder when the chat is not tied to a project. */
export function conversationWorkspace(service: ControlRoomService, projectId: string | null): ConversationWorkspace | null {
  const projects = service.store.listProjects().filter((project) => !projectId || project.id === projectId);
  const paths = [...new Set(projects.flatMap((project) => project.directories.map((directory) => directory.path)))];
  if (!paths.length) return null;
  return { cwd: paths[0]!, additionalDirectories: paths.slice(1) };
}
