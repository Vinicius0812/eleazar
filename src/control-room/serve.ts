import { join } from "node:path";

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
import { configureGroupApis } from "../adapters/group-chat-http.js";
import { groupChatDemo } from "./group-chat-demo.js";
import { AcpConversationAgent } from "../adapters/acp-conversation-agent.js";

// Snapshot dedicated credentials and immediately scrub the child-process environment.
const groupLive = configureGroupApis(process.env);
const port = Number(process.env.ELEAZAR_CONTROL_ROOM_PORT ?? "4317");
if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error("ELEAZAR_CONTROL_ROOM_PORT deve ser uma porta valida.");

const store = new SqliteControlRoomStore(join(process.cwd(), ".eleazar", "control-room.sqlite"));
store.recoverInterruptedExecutions("Host local reiniciado; execucao interrompida. Use Retomar para continuar de onde parou.");
store.failStreamingConversationMessages("O Eleazar foi reiniciado antes de a resposta terminar. Envie a mensagem de novo.", new Date().toISOString());
// ELEAZAR_CONTROL_ROOM_WORKTREES=off keeps every task running directly in its folder.
const isolate = process.env.ELEAZAR_CONTROL_ROOM_WORKTREES?.toLowerCase() !== "off";
const service = createLocalControlRoomService(store, isolate ? { worktreeRoot: join(process.cwd(), ".eleazar", "worktrees") } : {});
const publisher = new GitRepositoryPublisher();
const actions = new OutboundActionService(store, publisher);
actions.recoverInterrupted();
const pullRequests = new PullRequestService(store, new GhPullRequestInspector());
// Open pull requests are re-read periodically so the board follows CI and reviews. 0 disables it.
const pollSeconds = Number(process.env.ELEAZAR_CONTROL_ROOM_PR_POLL_SECONDS ?? "60");
if (Number.isFinite(pollSeconds) && pollSeconds > 0) {
  setInterval(() => { void pullRequests.refreshAll().catch(() => undefined); }, Math.max(pollSeconds, 15) * 1_000).unref();
}
const custom = await loadCustomProviders(process.cwd());
for (const warning of custom.warnings) console.warn(warning);
const orchestrator = createEleazar({ customProviders: custom.specs, preferences: (id) => store.getProviderPreferences(id) });
const executor = new ControlRoomTaskExecutor(service, orchestrator, orchestrator.registry);
const providers = new ProviderStatusService(orchestrator, service);
// Automatico reads the account limit and the operator's daily budget before choosing a provider.
orchestrator.router.useQuota((provider) => providers.quotaSignal(provider));
const terminals = new ProjectTerminals(service);
// The main chat and its coordinator run on the Claude account the operator already connected, never with write tools.
const conversations = createConversationService(store, service, orchestrator.registry,
  new AcpConversationAgent(() => orchestrator.registry.get("claude")?.adapter, () => orchestrator.registry.preferences("claude").defaultModel), executor, process.env.ELEAZAR_GROUP_CHAT_DEMO === "1" ? groupChatDemo : undefined, groupLive);
const server = createControlRoomServer(service, executor, providers, actions, pullRequests, new TaskFileExplorer(service), terminals,
  new CommitSuggestionService(store, publisher, orchestrator), conversations);
// The shells belong to this host: they end with it.
for (const signal of ["SIGINT", "SIGTERM"] as const) process.once(signal, () => { void Promise.allSettled([providers.login.close(), terminals.closeAll()]).finally(() => process.exit(0)); });
server.listen(port, "127.0.0.1", () => {
  console.log(`Eleazar Control Room API: http://127.0.0.1:${port}`);
});
