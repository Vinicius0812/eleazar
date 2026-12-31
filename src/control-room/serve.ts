import { join, resolve } from "node:path";

import { SqliteControlRoomStore } from "../persistence/sqlite-control-room-store.js";
import { createEleazar, loadCustomProviders } from "../create-eleazar.js";
import { createControlRoomApi } from "./local-api.js";
import { createLocalControlRoomService } from "./local-service.js";
import { ControlRoomTaskExecutor } from "./task-executor.js";
import { ProviderStatusService } from "./provider-status.js";
import { restartedAnswerError } from "../core/consumption-history.js";
import { OutboundActionService } from "../core/outbound-actions.js";
import { GitRepositoryPublisher } from "../adapters/git-publisher.js";
import { runGit } from "../adapters/git-runner.js";
import { GitWorktreeProvisioner } from "../core/git-worktree-provisioner.js";
import { PullRequestService } from "../core/pull-requests.js";
import { GhPullRequestInspector } from "../adapters/gh-pull-requests.js";
import { ProjectTerminals } from "./project-terminal.js";
import { CommitSuggestionService } from "./commit-suggestion.js";
import { createConversationService } from "./conversations.js";
import { createCoordinationService } from "./coordinations.js";
import { AutomationService } from "./automations.js";
import { createGoalExecution, type GoalExecution } from "./goal-execution.js";
import { GoalPlanner } from "./goal-planner.js";
import { LocalGoalPlanService } from "./goal-plans.js";
import { LocalGoalService } from "./goals.js";
import { configureGroupApis } from "../adapters/group-chat-http.js";
import { createGroupAcp } from "../adapters/group-acp.js";
import { isolatedGroup, isolationReader } from "../core/isolation.js";
import { groupChatDemo } from "./group-chat-demo.js";
import { AcpConversationAgent } from "../adapters/acp-conversation-agent.js";
import { createControlRoomBackup } from "../persistence/control-room-backup.js";
import { controlRoomRestartExitCode, HostMaintenance, scheduleAutomaticBackup } from "./host-maintenance.js";
import { acquireHostLock, assertPortFree, listenError, type HostLock } from "./host-lock.js";
import { shutDownHost } from "./host-shutdown.js";
import { agentProcesses } from "../adapters/process-tree.js";

// Snapshot dedicated credentials and immediately scrub the child-process environment.
const groupLive = configureGroupApis(process.env);
const port = Number(process.env.ELEAZAR_CONTROL_ROOM_PORT ?? "4317");
if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error("ELEAZAR_CONTROL_ROOM_PORT deve ser uma porta valida.");

const stateDirectory = resolve(process.env.ELEAZAR_CONTROL_ROOM_DATA_DIR || ".eleazar");
const databasePath = join(stateDirectory, "control-room.sqlite");
// Opening the store already migrates, and the recovery below ends every execution on record: only the owner may do it.
const lock = await claimHost();
const store = openStore();
store.recoverInterruptedExecutions("Host local reiniciado; execucao interrompida. Use Retomar para continuar de onde parou.");
store.failStreamingConversationMessages(restartedAnswerError, new Date().toISOString());
store.consumption.interruptOpenCalls(new Date().toISOString());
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
orchestrator.router.useQuota((provider) => providers.quotaSignal(provider), (ids) => providers.refreshQuota(ids));
const terminals = new ProjectTerminals(service);
// The main chat and its coordinator run on the Claude account the operator already connected, never with write tools.
const groupAcp = isolatedGroup(createGroupAcp(id => orchestrator.registry.preferences(id)), isolationReader(orchestrator.registry));
const coordinations = createCoordinationService(store, service, groupAcp, executor);
coordinations.recoverInterrupted();
const conversations = createConversationService(store, service, orchestrator.registry,
  new AcpConversationAgent(() => orchestrator.registry.get("claude")?.adapter, () => orchestrator.registry.preferences("claude").defaultModel),
  executor, process.env.ELEAZAR_GROUP_CHAT_DEMO === "1" ? groupChatDemo : undefined, groupLive,
  groupAcp);
// It starts only after the port is open, and asks `host` before each step.
const automations = new AutomationService({ store: store.automations, service, executor,
  quota: (provider, scope) => providers.quotaReading(provider, scope), blocked: (): boolean => host.inMaintenance });
// Registration only: it receives the ids of the providers, never the executor or an adapter.
const goals = new LocalGoalService({ store: store.goals, service, providers: () => orchestrator.registry.ids(),
  onChanged: (id: string): void => { goalPlanner.cancel(id); goalExecution.executor.pause(id); } });
// It sends one turn, only when the operator asks. Nothing here receives a way to run a step.
const goalPlanner: GoalPlanner = new GoalPlanner({ goals, store: store.goals, service, registry: orchestrator.registry, routing: executor, consumption: store.consumption,
  quota: (id) => orchestrator.router.quota(id), currentPlan: (id) => store.goals.getGoalPlan(id)?.plan ?? null });
goalPlanner.recoverInterrupted();
const goalPlans = new LocalGoalPlanService({ goals, store: store.goals, service, providers: () => orchestrator.registry.ids(), planner: goalPlanner });
// Runs one step at a time, only after an explicit start. Writes stay in the worktree of the goal. A restart pauses what it cut and resends nothing.
const goalExecution: GoalExecution = createGoalExecution({ goals, plans: goalPlans, store: store.goals, runs: store.goalRuns, service, registry: orchestrator.registry,
  routing: executor, consumption: store.consumption, quota: (id) => orchestrator.router.quota(id), approvals: "operator",
  audit: store.goalActions,
  // Turned off, no worktree is created, and a goal that has one still never uses the original folder.
  isolation: { store: store.goalWorktrees, git: runGit, ...(isolate ? { provisioner: new GitWorktreeProvisioner(join(stateDirectory, "goal-worktrees"), runGit) } : {}) },
  onError: (error) => { console.error("Falha ao registrar o fim da execução de uma meta:", error instanceof Error ? error.message : error); } });
goalExecution.executor.recoverInterrupted();
const automaticBackupHours = Number(process.env.ELEAZAR_CONTROL_ROOM_BACKUP_HOURS ?? "0");
if (!Number.isInteger(automaticBackupHours) || automaticBackupHours < 0 || automaticBackupHours > 168) {
  throw new Error("ELEAZAR_CONTROL_ROOM_BACKUP_HOURS deve ser um número inteiro entre 0 e 168.");
}
const host = new HostMaintenance({
  busy: () => [
    ...(store.hasActiveTasks() || executor.hasActiveRuns() ? ["tarefas em execução ou preparação"] : []),
    ...(conversations.hasActiveTurns() ? ["respostas de chat em andamento"] : []),
    ...(coordinations.hasActive() ? ["coordenação de modelos em andamento"] : []),
    ...(automations.hasActive() ? ["automação em preparação"] : []),
    ...(goalPlanner.hasActive() ? ["planejamento de meta em andamento"] : []),
    ...(goalExecution.executor.hasActive() ? ["meta em execução"] : []),
    ...(terminals.hasOpenSessions() ? ["terminais abertos"] : []),
    ...(providers.login.active ? ["login de provedor em andamento"] : [])
  ],
  backup: () => createControlRoomBackup(databasePath, join(stateDirectory, "backups")),
  automaticBackupHours,
  coordination: true,
  automations: true,
  goals: true,
  ...(process.env.ELEAZAR_MANAGED_CONTROL_ROOM === "1" ? { restart: () => {
    // Explicit exit: the open IPC channel keeps this process alive after the server closes.
    server.close(() => { store.close(); lock.release(); process.exit(controlRoomRestartExitCode); });
    server.closeAllConnections();
  } } : {})
});
const server = createControlRoomApi({ service, executor, providers, actions, pullRequests, terminals,
  suggestions: new CommitSuggestionService(store, publisher, orchestrator, store.consumption), conversations, host, coordinations, automations, goals, goalPlans, goalExecution });
if (Number.isFinite(pollSeconds) && pollSeconds > 0) {
  // Not a request: a slow GitHub answer must not refuse a backup or a restart. The pass stops when one begins.
  setInterval(() => {
    if (!host.inMaintenance) void pullRequests.refreshAll(() => !host.inMaintenance).catch(() => undefined);
  }, Math.max(pollSeconds, 15) * 1_000).unref();
}
const stopBackups = automaticBackupHours > 0 ? scheduleAutomaticBackup(host, automaticBackupHours * 3_600_000,
  (error) => console.error("Falha no backup automático:", error instanceof Error ? error.message : error)) : undefined;
// Agents, shells and logins belong to this host: they end with it. A repeated signal waits for the same shutdown.
let ending = false;
const shutdown = () => {
  if (ending) return;
  ending = true;
  const reason = "O Eleazar foi encerrado durante a execução.";
  stopBackups?.();
  host.close();
  server.close();
  server.closeAllConnections();
  void shutDownHost({
    stop: [
      () => automations.close(),
      () => goalPlanner.closeAll(),
      () => goalExecution.executor.closeAll(),
      () => executor.closeAll(`${reason} Use Retomar para continuar de onde parou.`),
      () => conversations.closeAll(`${reason} Envie a mensagem de novo.`),
      () => coordinations.closeAll(),
      () => providers.login.close(),
      () => terminals.closeAll()
    ],
    endProcesses: (timeoutMs) => agentProcesses.close(timeoutMs),
    finish: [() => store.close(), () => lock.release()]
  }).then((code) => process.exit(code), () => process.exit(1));
};
for (const signal of ["SIGINT", "SIGTERM"] as const) process.on(signal, shutdown);
// Windows delivers no SIGTERM: the launcher asks by closing the IPC channel, which also closes if the launcher dies.
process.on("disconnect", shutdown);
if (process.connected === false) shutdown(); // it closed while this module was loading
// The desktop app shows how much memory its server uses. The answer is only that number.
process.on("message", (message) => {
  if (message === "eleazar:resources" && process.connected) process.send?.({ rss: process.memoryUsage().rss }, undefined, undefined, () => undefined);
});
server.once("error", (error) => {
  store.close();
  lock.release();
  refuse(listenError(error, port));
});
server.listen(port, "127.0.0.1", () => {
  console.log(`Eleazar Control Room API: http://127.0.0.1:${port}`);
  automations.start();
});

async function claimHost(): Promise<HostLock> {
  try {
    const owned = acquireHostLock(stateDirectory);
    try { await assertPortFree(port); return owned; }
    catch (error) { owned.release(); throw error; }
  } catch (error) { return refuse(error); }
}
/** A failed migration was already rolled back; a newer database was not touched. Either way the operator reads why. */
function openStore(): SqliteControlRoomStore {
  try { return new SqliteControlRoomStore(databasePath); }
  catch (error) { lock.release(); return refuse(error); }
}
function refuse(error: unknown): never {
  console.error(error instanceof Error ? error.message : String(error));
  process.exit(1);
}
