import { join, resolve } from "node:path";

import { SqliteControlRoomStore } from "../persistence/sqlite-control-room-store.js";
import { createEleazar, loadCustomProviders } from "../create-eleazar.js";
import { createControlRoomServer } from "./local-api.js";
import { createLocalControlRoomService } from "./local-service.js";
import { ControlRoomTaskExecutor } from "./task-executor.js";
import { ProviderStatusService } from "./provider-status.js";
import { OutboundActionService } from "../core/outbound-actions.js";
import { GitRepositoryPublisher } from "../adapters/git-publisher.js";
import { PullRequestService } from "../core/pull-requests.js";
import { GhPullRequestInspector } from "../adapters/gh-pull-requests.js";
import { TaskFileExplorer } from "./file-explorer.js";
import { ProjectTerminals } from "./project-terminal.js";
import { CommitSuggestionService } from "./commit-suggestion.js";
import { createConversationService } from "./conversations.js";
import { createCoordinationService } from "./coordinations.js";
import { configureGroupApis } from "../adapters/group-chat-http.js";
import { createGroupAcp } from "../adapters/group-acp.js";
import { groupChatDemo } from "./group-chat-demo.js";
import { AcpConversationAgent } from "../adapters/acp-conversation-agent.js";
import { createControlRoomBackup } from "../persistence/control-room-backup.js";
import { controlRoomRestartExitCode, HostMaintenance } from "./host-maintenance.js";

// Snapshot dedicated credentials and immediately scrub the child-process environment.
const groupLive = configureGroupApis(process.env);
const port = Number(process.env.ELEAZAR_CONTROL_ROOM_PORT ?? "4317");
if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error("ELEAZAR_CONTROL_ROOM_PORT deve ser uma porta valida.");

const stateDirectory = resolve(process.env.ELEAZAR_CONTROL_ROOM_DATA_DIR || ".eleazar");
const databasePath = join(stateDirectory, "control-room.sqlite");
const store = new SqliteControlRoomStore(databasePath);
store.recoverInterruptedExecutions("Host local reiniciado; execucao interrompida. Use Retomar para continuar de onde parou.");
store.failStreamingConversationMessages("O Eleazar foi reiniciado antes de a resposta terminar. Envie a mensagem de novo.", new Date().toISOString());
// ELEAZAR_CONTROL_ROOM_WORKTREES=off keeps every task running directly in its folder.
const isolate = process.env.ELEAZAR_CONTROL_ROOM_WORKTREES?.toLowerCase() !== "off";
const service = createLocalControlRoomService(store, isolate ? { worktreeRoot: join(stateDirectory, "worktrees") } : {});
const publisher = new GitRepositoryPublisher();
const actions = new OutboundActionService(store, publisher);
actions.recoverInterrupted();
const pullRequests = new PullRequestService(store, new GhPullRequestInspector());
// Open pull requests are re-read periodically so the board follows CI and reviews. 0 disables it.
const pollSeconds = Number(process.env.ELEAZAR_CONTROL_ROOM_PR_POLL_SECONDS ?? "60");
const custom = await loadCustomProviders(process.cwd());
for (const warning of custom.warnings) console.warn(warning);
const orchestrator = createEleazar({ customProviders: custom.specs, preferences: (id) => store.getProviderPreferences(id) });
const executor = new ControlRoomTaskExecutor(service, orchestrator, orchestrator.registry);
const providers = new ProviderStatusService(orchestrator, service);
// Automatico reads the account limit and the operator's daily budget before choosing a provider.
orchestrator.router.useQuota((provider) => providers.quotaSignal(provider));
const terminals = new ProjectTerminals(service);
// The main chat and its coordinator run on the Claude account the operator already connected, never with write tools.
const groupAcp = createGroupAcp(id => orchestrator.registry.preferences(id));
const coordinations = createCoordinationService(store, service, groupAcp, executor);
coordinations.recoverInterrupted();
const conversations = createConversationService(store, service, orchestrator.registry,
  new AcpConversationAgent(() => orchestrator.registry.get("claude")?.adapter, () => orchestrator.registry.preferences("claude").defaultModel),
  executor, process.env.ELEAZAR_GROUP_CHAT_DEMO === "1" ? groupChatDemo : undefined, groupLive,
  groupAcp);
const automaticBackupHours = Number(process.env.ELEAZAR_CONTROL_ROOM_BACKUP_HOURS ?? "0");
if (!Number.isInteger(automaticBackupHours) || automaticBackupHours < 0 || automaticBackupHours > 168) {
  throw new Error("ELEAZAR_CONTROL_ROOM_BACKUP_HOURS deve ser um número inteiro entre 0 e 168.");
}
const host = new HostMaintenance({
  busy: () => [
    ...(store.hasActiveTasks() || executor.hasActiveRuns() ? ["tarefas em execução ou preparação"] : []),
    ...(conversations.hasActiveTurns() ? ["respostas de chat em andamento"] : []),
    ...(coordinations.hasActive() ? ["coordenação de modelos em andamento"] : []),
    ...(terminals.hasOpenSessions() ? ["terminais abertos"] : []),
    ...(providers.login.active ? ["login de provedor em andamento"] : [])
  ],
  backup: () => createControlRoomBackup(databasePath, join(stateDirectory, "backups")),
  automaticBackupHours,
  coordination: true,
  ...(process.env.ELEAZAR_MANAGED_CONTROL_ROOM === "1" ? { restart: () => {
    server.close(() => { store.close(); process.exitCode = controlRoomRestartExitCode; });
    server.closeAllConnections();
  } } : {})
});
const server = createControlRoomServer(service, executor, providers, actions, pullRequests, new TaskFileExplorer(service), terminals,
  new CommitSuggestionService(store, publisher, orchestrator), conversations, host, coordinations);
if (Number.isFinite(pollSeconds) && pollSeconds > 0) {
  setInterval(() => { void host.request(() => pullRequests.refreshAll()).catch(() => undefined); }, Math.max(pollSeconds, 15) * 1_000).unref();
}
if (automaticBackupHours > 0) {
  setInterval(() => {
    if (host.info().busy.length) return;
    void host.backup().catch((error: unknown) => console.error("Falha no backup automático:", error instanceof Error ? error.message : error));
  }, automaticBackupHours * 3_600_000).unref();
}
// The shells belong to this host: they end with it.
for (const signal of ["SIGINT", "SIGTERM"] as const) process.once(signal, () => { void Promise.allSettled([providers.login.close(), terminals.closeAll()]).finally(() => process.exit(0)); });
server.listen(port, "127.0.0.1", () => {
  console.log(`Eleazar Control Room API: http://127.0.0.1:${port}`);
});
