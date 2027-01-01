import { PathPicker } from "./components/PathPicker.js";
import {
  useCallback,
  useEffect,
  useState,
  useRef,
  type FormEvent,
  type ReactNode,
  type CSSProperties,
} from "react";
import {
  Activity,
  ArrowLeft,
  Download,
  Upload,
  Undo2,
  ArrowRight,
  Bell,
  BookOpen,
  Bot,
  BellOff,
  Keyboard,
  Check,
  ChevronDown,
  ChevronRight,
  Clock3,
  FolderGit2,
  FolderTree,
  Gauge,
  GitBranch,
  GitCompare,
  House,
  Inbox,
  Kanban,
  List,
  MessageSquare,
  Settings,
  ListTodo,
  Moon,
  Plus,
  Play,
  PanelLeftClose,
  PanelLeftOpen,
  PanelRightClose,
  PanelRightOpen,
  Pencil,
  Pin,
  PinOff,
  Trash2,
  PlugZap,
  RefreshCw,
  Search,
  ShieldCheck,
  Terminal,
  Sun,
  Target,
  Workflow,
  X,
} from "lucide-react";
import { LoadingOverlay } from "./components/LoadingOverlay.js";
import { Modal } from "./components/Modal.js";
import { Select } from "./components/Select.js";
import { ExecutionResultPage } from "./components/ExecutionResultPage.js";
import { RunHistory } from "./components/RunHistory.js";
import { FileExplorerPage, fileExplorerHash, fileExplorerRoute } from "./components/FileExplorerPage.js";
import { ExecutionLaunchFields } from "./components/ExecutionLaunchFields.js";
import { useExecutionLaunch } from "./components/useExecutionLaunch.js";
import { usePendingPermissions } from "./components/PendingPermissions.js";
import { TaskComposer } from "./components/TaskComposer.js";
import { TaskWorkspace } from "./components/TaskWorkspace.js";
import { TaskTabs, taskTabHash, taskTabRoute } from "./components/TaskTabs.js";
import { TaskResult } from "./components/TaskResult.js";
import { ComparisonPage, comparisonRoute } from "./components/ComparisonPage.js";
import { ProjectPage, projectHash, projectRoute } from "./components/ProjectPage.js";
import { ProjectTerminal } from "./components/ProjectTerminal.js";
import { ProjectList } from "./components/ProjectList.js";
import { TaskSidePanel } from "./components/TaskSidePanel.js";
import { SkillsPage } from "./components/SkillsPage.js";
import { deletionWarning } from "./services/skill-usage.js";
import { SettingsNavigation, SettingsPage, settingsSection } from "./components/SettingsPage.js";
import { GitPage } from "./components/GitPage.js";
import { BudgetAlerts } from "./components/Budgets.js";
import { OrchestrationPage } from "./components/OrchestrationPage.js";
import { AutomationsPage } from "./components/AutomationsPage.js";
import { ConsumptionPage } from "./components/ConsumptionPage.js";
import { GoalsPage, goalRoute } from "./components/GoalsPage.js";
import { HomePage } from "./components/HomePage.js";
import { WorkspaceSplitter, useCompactPanel, usePanelPreference, usePanelWidth } from "./components/WorkspaceSplitter.js";
import { HostDiagnostics, useHostDiagnostics } from "./components/HostDiagnostics.js";
import { InterfaceWelcome, WorkspaceGuide, useInterfacePreference, type InterfacePreference } from "./components/InterfaceProfile.js";
import { ChatPage, chatHash, chatRoute, preferredChatHash } from "./components/ChatPage.js";
import { AgentsPage } from "./components/AgentsPage.js";
import { CatalogImportDialog } from "./components/CatalogImportDialog.js";
import { CatalogUndoDialog } from "./components/CatalogUndoDialog.js";
import { mayOpenAddress } from "./services/catalog-draft.js";
import { TaskFollowUp } from "./components/TaskFollowUp.js";
import { useAutonomy } from "./services/autonomy.js";
import { MoreMenu } from "./components/MoreMenu.js";
import { TaskPublishing } from "./components/TaskPublishing.js";
import { DirectTaskPublishing } from "./components/DirectTaskPublishing.js";
import { TaskBoard } from "./components/TaskBoard.js";
import { AgentGlyph } from "./components/AgentGlyph.js";
import { CommandPalette, type CommandItem } from "./components/CommandPalette.js";
import { ProvidersPage, providerState, quotaStateLabel } from "./components/ProvidersPage.js";
import { pinnedFirst, placeTask } from "./services/board.js";
import { needsYou } from "./services/inbox.js";
import { NeedsYouInbox } from "./components/NeedsYouInbox.js";
import { resolveShortcut, shortcutList, type ShortcutAction } from "./services/shortcuts.js";
import { useGoalAttention } from "./services/goal-attention.js";
import { announce, goalNotificationsBetween, notificationSupport, notificationsBetween } from "./services/notifications.js";
import { desktopBridge, followDesktop } from "./services/desktop.js";
import { isStartupPage, lastChatHash, lastChatKey, startupPageKey, type StartupPage } from "./services/startup.js";
import markUrl from "./assets/icons/eleazar-mark.svg";
import maestroUrl from "./assets/icons/eleazar-maestro.svg";
import type {
  Approval,
  ControlRoomClient,
  ControlRoomSnapshot,
  CreateTaskInput,
  TaskExecuteRequest,
  TaskProposal,
  TaskOutboundAction,
  ExecutionDetail,
  ProjectIsolation,
  Project,
  ProviderStatus,
  TaskTemplate,
  Skill,
  AgentProfile,
  Run,
  Task,
} from "./services/contracts.js";
import { isLiveExecution, priorityOrder } from "./services/contracts.js";
import { readableRunSummary } from "./services/run-messages.js";
import { isolationLabel as isolationLabels, taskStatusLabel as statuses } from "./services/labels.js";
const priorities = { critical: "Crítica", high: "Alta", normal: "Normal", low: "Baixa" };
const navigation: ReadonlyArray<{ id: PageRoute; label: string; icon: typeof Activity; pages: readonly PageRoute[] }> = [
  { id: "overview", label: "Início", icon: House, pages: ["overview"] },
  { id: "chat", label: "Chat", icon: MessageSquare, pages: ["chat"] },
  { id: "tasks", label: "Tarefas", icon: ListTodo, pages: ["tasks"] },
  { id: "projects", label: "Projetos", icon: FolderGit2, pages: ["projects"] },
  { id: "git", label: "Central Git", icon: GitBranch, pages: ["git"] },
  { id: "orchestration", label: "Orquestração", icon: Workflow, pages: ["orchestration"] },
  { id: "goals", label: "Metas", icon: Target, pages: ["goals"] },
  { id: "automations", label: "Automações", icon: Clock3, pages: ["automations"] },
  { id: "consumption", label: "Consumo", icon: Gauge, pages: ["consumption"] },
  { id: "executions", label: "Histórico", icon: Activity, pages: ["executions", "logs"] },
  { id: "settings", label: "Configurações", icon: Settings, pages: ["settings", "providers", "agents", "skills"] },
];
const settingsPages: Record<string, string> = { providers: "Provedores", agents: "Agentes", skills: "Skills" };
const sidebarTaskLimit = 6;
type Crumb = { label: string; href?: string; onClick?: () => void };
function readCollapsedProjects(): string[] {
  try {
    const value: unknown = JSON.parse(window.localStorage.getItem("eleazar.collapsedProjects") ?? "[]");
    return Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : [];
  } catch {
    return [];
  }
}
type DialogState =
  | { kind: "project" }
  | { kind: "edit-project"; project: Project }
  | { kind: "catalog-import" }
  | { kind: "catalog-undo" }
  | { kind: "execute"; task: Task }
  | { kind: "related"; task: Task }
  | { kind: "approval"; approval: Approval }
  | null;
function Panel({
  id,
  title,
  eyebrow,
  action,
  children,
}: {
  id: string;
  title: string;
  eyebrow?: string;
  action?: ReactNode;
  children: ReactNode;
}) {
  return (
    <section id={id} aria-labelledby={`${id}-title`} className="panel">
      <div className="panel-heading">
        <div>
          {eyebrow && <span className="eyebrow">{eyebrow}</span>}
          <h2 id={`${id}-title`} tabIndex={-1}>
            {title}
          </h2>
        </div>
        {action}
      </div>
      {children}
    </section>
  );
}
function importSummary(result: { skills: { added: string[]; replaced: string[]; skipped: string[] }; agents: { added: string[]; replaced: string[]; skipped: string[] }; warnings: string[] }): string {
  const part = (label: string, group: { added: string[]; replaced: string[]; skipped: string[] }) =>
    `${label}: ${group.added.length} nova(s), ${group.replaced.length} substituída(s), ${group.skipped.length} mantida(s)`;
  return `Importação concluída. ${part("Skills", result.skills)}; ${part("agentes", result.agents)}.${result.warnings.length ? ` Avisos: ${result.warnings.join(" ")}` : ""}`;
}
function message(reason: unknown) {
  return reason instanceof Error
    ? reason.message
    : "Não foi possível concluir a operação.";
}
function routeId(hash: string, page: "executions" | "tasks" | "skills" | "agents"): string | null {
  const [section, id, ...remaining] = hash.replace(/^#\/?/, "").split("/");
  if (section !== page || !id || remaining.length) return null;
  try {
    return decodeURIComponent(id);
  } catch {
    return null;
  }
}
type PageRoute = "git" | "orchestration" | "goals" | "automations" | "consumption" | "chat" | "settings" | "overview" | "inbox" | "skills" | "agents" | "projects" | "tasks" | "executions" | "approvals" | "providers" | "logs" | "not-found";
type Theme = "light" | "dark";

const narrowScreen = "(max-width: 760px)";

function preferredTheme(): Theme {
  const saved = window.localStorage.getItem("eleazar.theme");
  if (saved === "light" || saved === "dark") return saved;
  return window.matchMedia?.("(prefers-color-scheme: dark)").matches ? "dark" : "light";
}

function pageFromHash(hash: string): PageRoute {
  const value = hash.replace(/^#\/?/, "").split("?")[0]!.split("/")[0] || "chat";
  return ["git", "orchestration", "goals", "automations", "consumption", "chat", "settings", "overview", "inbox", "skills", "agents", "projects", "tasks", "executions", "approvals", "providers", "logs"].includes(value) ? value as PageRoute : "not-found";
}
/** Records rendered at a time in Registros. */
const logPageSize = 200;
export function App({ client }: { client: ControlRoomClient }) {
  const [data, setData] = useState<ControlRoomSnapshot | null>(null);
  const [error, setError] = useState("");
  const [formError, setFormError] = useState("");
  // A success notice belongs to the route it was raised on (or navigated to by the same action)
  // and is hidden once the route changes. Errors are separate state and are never hidden by this.
  const [noticeState, setNoticeState] = useState({ text: "", hash: "" });
  const setNotice = (text: string) => setNoticeState({ text, hash: window.location.hash });
  const [busy, setBusy] = useState(false);
  const [dialog, setDialog] = useState<DialogState>(null);
  const [projectFilter, setProjectFilter] = useState("all");
  const [query, setQuery] = useState("");
  const [logLevel, setLogLevel] = useState("all");
  const [logLimit, setLogLimit] = useState(logPageSize);
  const [taskView, setTaskView] = useState<"board" | "list">(() => window.localStorage.getItem("eleazar.taskView") === "list" ? "list" : "board");
  useEffect(() => { window.localStorage.setItem("eleazar.taskView", taskView); }, [taskView]);
  const [startup, setStartup] = usePanelPreference<StartupPage>(startupPageKey, "new-chat", isStartupPage);
  const [resumedHash, setResumedHash] = useState(() => startup === "last-chat" && (!window.location.hash || window.location.hash === "#/") ? lastChatHash() : null);
  const [initialHash] = useState(() => {
    const current = window.location.hash;
    if (current && current !== "#/") return current;
    if (startup === "overview") return "#/overview";
    return resumedHash ?? current;
  });
  /** Grows when the operator refreshes a page that reads its own data (Git and orchestration). */
  const [gitRevision, setGitRevision] = useState(0);
  const [hash, setHash] = useState(initialHash);
  useEffect(() => {
    const current = window.location.hash;
    if (initialHash && (!current || current === "#/")) window.history.replaceState(null, "", initialHash);
  }, [initialHash]);
  const resumeMissingChat = useCallback(() => {
    if (!resumedHash || window.location.hash !== resumedHash) return;
    try { if (lastChatHash() === resumedHash) window.localStorage.removeItem(lastChatKey); } catch { /* storage may be disabled */ }
    const next = preferredChatHash();
    window.history.replaceState(null, "", next);
    setHash(next);
    setResumedHash(null);
  }, [resumedHash]);
  const notice = noticeState.hash === hash ? noticeState.text : "";
  // Discard (not just hide) a notice from a previous route so it cannot reappear on return.
  useEffect(() => { setNoticeState((current) => current.hash === hash ? current : { text: "", hash: "" }); }, [hash]);
  const active = pageFromHash(hash);
  // An open skill or agent (`#/skills/<id>`) still belongs to its section.
  const setting = settingsSection(hash.replace(/^(#\/(?:skills|agents))\/.*$/, "$1"));
  const inSettings = active === "settings" || active in settingsPages;
  const host = useHostDiagnostics(client, active === "settings", () => {
    void client.getSnapshot().then((snapshot) => { setData(snapshot); setError(""); }).catch((reason) => setError(message(reason)));
  });
  const executionRoute = routeId(hash, "executions");
  const publishRoute = taskTabRoute(hash, "publish");
  const conversationRoute = taskTabRoute(hash, "conversation");
  const taskRoute = routeId(hash, "tasks") ?? publishRoute ?? conversationRoute;
  const filesRoute = fileExplorerRoute(hash);
  const comparisonId = comparisonRoute(hash);
  const chatView = chatRoute(hash);
  const projectView = projectRoute(hash);
  const goalId = goalRoute(hash);
  const [projectDirectories, setProjectDirectories] = useState<Array<{ id?: string; name: string; path: string }>>([{ name: "", path: "" }]);
  const [executionDetail, setExecutionDetail] = useState<ExecutionDetail | null>(null);
  const [executionLoading, setExecutionLoading] = useState(false);
  const [executionError, setExecutionError] = useState("");
  const [providers, setProviders] = useState<ProviderStatus[]>([]);
  const [providersLoading, setProvidersLoading] = useState(false);
  const [providersError, setProvidersError] = useState("");
  const [providerPending, setProviderPending] = useState<string | null>(null);
  const [narrow, setNarrow] = useState(() => window.matchMedia?.(narrowScreen).matches ?? false);
  const [narrowCollapsed, setNarrowCollapsed] = useState(true);
  const [desktopCollapsed, setDesktopCollapsed] = useState(() => window.localStorage.getItem("eleazar.sidebarCollapsed") === "true");
  const collapsed = narrow ? narrowCollapsed : desktopCollapsed;
  const navigationPanel = usePanelWidth("navigation");
  const contextPanel = usePanelWidth("context");
  const compactTask = useCompactPanel("(max-width: 1100px)");
  const [contextDesktop, setContextDesktop] = usePanelPreference<boolean>("eleazar.workspaceContextOpen", true, (value) => typeof value === "boolean");
  const [contextCompact, setContextCompact] = usePanelPreference<boolean>("eleazar.workspaceContextCompactOpen", false, (value) => typeof value === "boolean");
  const contextOpen = compactTask ? contextCompact : contextDesktop;
  const [theme, setTheme] = useState<Theme>(preferredTheme);
  const [interfacePreference, setInterfacePreference] = useInterfacePreference();
  const [paletteOpen, setPaletteOpen] = useState(false);
  const [collapsedProjects, setCollapsedProjects] = useState<string[]>(readCollapsedProjects);
  const [chatExpandedProjects, setChatExpandedProjects] = useState<string[]>([]);
  const focusedChat = Boolean(chatView || projectView?.section === "chat");
  useEffect(() => { window.localStorage.setItem("eleazar.collapsedProjects", JSON.stringify(collapsedProjects)); }, [collapsedProjects]);
  const [shortcutsOpen, setShortcutsOpen] = useState(false);
  const [notificationsOn, setNotificationsOn] = useState(() => window.localStorage.getItem("eleazar.notifications") === "on" && notificationSupport() === "granted");
  useEffect(() => { window.localStorage.setItem("eleazar.notifications", notificationsOn ? "on" : "off"); }, [notificationsOn]);
  // Rebuilt every render so the handler sees the current route; the listener itself is added once.
  const onShortcut = useRef<(action: ShortcutAction) => void>(() => undefined);
  const blocksShortcuts = useRef(false);
  useEffect(() => {
    let pending = false;
    let pendingTimer: number | undefined;
    function onKeyDown(event: KeyboardEvent) {
      if ((event.ctrlKey || event.metaKey) && !event.altKey && event.key.toLocaleLowerCase() === "k") {
        event.preventDefault();
        setPaletteOpen((value) => !value);
        return;
      }
      if (event.defaultPrevented || blocksShortcuts.current) { pending = false; return; }
      const resolved = resolveShortcut(event, pending);
      pending = resolved.pending;
      window.clearTimeout(pendingTimer);
      // A "G" that is not followed by another key soon is forgotten.
      if (pending) pendingTimer = window.setTimeout(() => { pending = false; }, 1_500);
      if (!resolved.action) return;
      event.preventDefault();
      onShortcut.current(resolved.action);
    }
    window.addEventListener("keydown", onKeyDown);
    return () => { window.removeEventListener("keydown", onKeyDown); window.clearTimeout(pendingTimer); };
  }, []);
  const focusTrigger = useRef<HTMLElement | null>(null);
  useEffect(() => {
    if (!dialog && !busy && focusTrigger.current) {
      if (focusTrigger.current.isConnected) focusTrigger.current.focus();
      else (document.getElementById("task-workspace-title") ?? document.getElementById("inbox-title"))?.focus();
      focusTrigger.current = null;
    }
  }, [dialog, busy]);
  useEffect(() => {
    let alive = true;
    setData(null);
    setError("");
    client
      .getSnapshot()
      .then((snapshot) => {
        if (alive) setData(snapshot);
      })
      .catch((reason) => {
        if (alive) setError(message(reason));
      });
    return () => {
      alive = false;
    };
  }, [client]);
  // Old approvals links land in the inbox.
  useEffect(() => {
    const page = pageFromHash(hash);
    if (page !== "approvals") return;
    const next = "#/inbox";
    window.history.replaceState(null, "", next);
    setHash(next);
  }, [hash]);
  const shownHash = useRef(hash);
  shownHash.current = hash;
  useEffect(() => {
    const onHashChange = () => {
      // Menu, shortcuts and Back land here. Refusing to lose a draft puts its address back, without dropping history.
      if (!mayOpenAddress(window.location.hash)) { window.history.pushState(null, "", shownHash.current); return; }
      setHash(window.location.hash);
      setResumedHash((resumed) => resumed === window.location.hash ? resumed : null);
      setNarrowCollapsed(true);
    };
    window.addEventListener("hashchange", onHashChange);
    return () => window.removeEventListener("hashchange", onHashChange);
  }, []);
  useEffect(() => {
    if (!executionRoute) { setExecutionDetail(null); return; }
    let alive = true;
    setExecutionLoading(true); setExecutionError(""); setExecutionDetail(null);
    client.getExecutionDetail(executionRoute).then((detail) => { if (alive) setExecutionDetail(detail); })
      .catch((reason) => { if (alive) setExecutionError(message(reason)); })
      .finally(() => { if (alive) setExecutionLoading(false); });
    return () => { alive = false; };
  }, [client, executionRoute]);
  useEffect(() => {
    const media = window.matchMedia?.(narrowScreen);
    function onResize(event: MediaQueryListEvent) {
      setNarrow(event.matches);
      if (event.matches) setNarrowCollapsed(true);
    }
    media?.addEventListener?.("change", onResize);
    return () => media?.removeEventListener?.("change", onResize);
  }, []);
  useEffect(() => { window.localStorage.setItem("eleazar.sidebarCollapsed", String(desktopCollapsed)); }, [desktopCollapsed]);
  useEffect(() => {
    document.documentElement.dataset.theme = theme;
    document.documentElement.style.colorScheme = theme;
    window.localStorage.setItem("eleazar.theme", theme);
  }, [theme]);
  useEffect(() => {
    if (active !== "overview" && active !== "chat" && projectView?.section !== "chat" && active !== "settings" && active !== "providers" && active !== "agents" && active !== "goals" && active !== "automations" && active !== "consumption" && dialog?.kind !== "execute" && !taskRoute) return;
    let alive = true;
    setProvidersLoading(true); setProvidersError("");
    client.getProviderStatuses(false, active === "providers").then((items) => { if (alive) setProviders(items); }).catch((reason) => { if (alive) setProvidersError(message(reason)); }).finally(() => { if (alive) setProvidersLoading(false); });
    return () => { alive = false; };
  }, [active, client, dialog?.kind, Boolean(taskRoute), projectView?.section === "chat", active === "goals" || active === "automations" || active === "consumption" ? gitRevision : 0]);
  const [templates, setTemplates] = useState<TaskTemplate[]>([]);
  const [skills, setSkills] = useState<Skill[]>([]);
  const [agentProfiles, setAgentProfiles] = useState<AgentProfile[]>([]);
  /** False until the agents are read, or when reading fails: an unknown link is not shown as "not used". */
  const [agentsKnown, setAgentsKnown] = useState(false);
  const reloadCatalog = useCallback(() => {
    void client.listSkills().then(setSkills).catch(() => undefined);
    void client.listAgents().then((items) => { setAgentProfiles(items); setAgentsKnown(true); }).catch(() => setAgentsKnown(false));
  }, [client]);
  const inCatalog = active === "skills" || active === "agents";
  // Read again on entering the catalog, so the impact shown there is current.
  useEffect(() => { reloadCatalog(); if (inCatalog) setFormError(""); }, [reloadCatalog, inCatalog]);
  const composing = taskRoute === "new";
  useEffect(() => {
    if (!composing) return;
    let alive = true;
    client.listTemplates().then((items) => { if (alive) setTemplates(items); }).catch(() => undefined);
    return () => { alive = false; };
  }, [client, composing]);
  const launch = useExecutionLaunch(client, data?.runs ?? [], data?.tasks ?? [], dialog?.kind === "execute" ? dialog.task : null, providers, agentProfiles);
  const refreshSession = useCallback(() => {
    void client.getSnapshot().then(setData).catch(() => undefined);
    if (executionRoute) void client.getExecutionDetail(executionRoute).then((detail) => setExecutionDetail((current) => current?.execution.id === detail.execution.id ? detail : current)).catch(() => undefined);
  }, [client, executionRoute]);
  // A task waiting for a permission still has a turn in progress, which can end without the operator.
  const hasLiveTask = data?.tasks.some((task) => task.status === "planning" || task.status === "running" || data.runs.some((run) => isLiveExecution(task, run))) ?? false;
  // The host re-reads open pull requests on its own; a slower poll keeps the board in step with CI and reviews.
  const hasOpenPullRequest = data?.pullRequests?.some((item) => item.state === "open") ?? false;
  const pollMs = hasLiveTask ? 2_000 : 15_000;
  useEffect(() => {
    if (!hasLiveTask && !hasOpenPullRequest) return;
    let alive = true;
    let timer: number;
    async function poll() {
      try {
        const snapshot = await client.getSnapshot();
        if (alive) {
          setData(snapshot);
          setError("");
        }
      } catch (reason) {
        if (alive) setError(message(reason));
      }
      if (alive) timer = window.setTimeout(poll, pollMs);
    }
    timer = window.setTimeout(poll, pollMs);
    return () => { alive = false; window.clearTimeout(timer); };
  }, [client, hasLiveTask, hasOpenPullRequest, pollMs, data?.tasks]);
  const previousFacts = useRef<ControlRoomSnapshot | null>(null);
  useEffect(() => {
    if (!data) return;
    const previous = previousFacts.current;
    previousFacts.current = data;
    // Only while the operator is elsewhere: on screen, the page itself already shows the change.
    if (!notificationsOn || (document.visibilityState === "visible" && document.hasFocus())) return;
    void announce(notificationsBetween(previous, data), desktopBridge());
  }, [data, notificationsOn]);
  const goalAttention = useGoalAttention(client, gitRevision);
  const previousGoals = useRef<typeof goalAttention>(null);
  useEffect(() => {
    if (!goalAttention) return;
    const previous = previousGoals.current;
    previousGoals.current = goalAttention;
    if (!notificationsOn || (document.visibilityState === "visible" && document.hasFocus())) return;
    void announce(goalNotificationsBetween(previous, goalAttention), desktopBridge());
  }, [goalAttention, notificationsOn]);
  // After a recovery the page reconnects to the new server in place, so nothing being written is lost.
  const reconnect = useRef(host.recheck);
  reconnect.current = host.recheck;
  useEffect(() => followDesktop(desktopBridge(), () => reconnect.current?.()), []);
  function open(next: DialogState) {
    focusTrigger.current = document.activeElement as HTMLElement | null;
    setFormError("");
    if (next?.kind === "project") setProjectDirectories([{ name: "", path: "" }]);
    if (next?.kind === "edit-project") setProjectDirectories(next.project.directories.map((directory) => ({ id: directory.id, name: directory.name, path: directory.path })));
    if (next?.kind === "execute") launch.reset();
    setDialog(next);
  }
  function navigate(next: PageRoute): void { window.location.hash = `/${next === "not-found" ? "chat" : next}`; }
  function openExecution(executionId: string) { window.location.hash = `/executions/${encodeURIComponent(executionId)}`; }
  function openTask(taskId: string) { window.location.hash = `/tasks/${encodeURIComponent(taskId)}`; }
  function backToDashboard() { navigate("executions"); }
  function showProjectTasks(projectId: string) { setProjectFilter(projectId); setQuery(""); navigate("tasks"); }
  function toggleProject(projectId: string) {
    (focusedChat ? setChatExpandedProjects : setCollapsedProjects)((current) => current.includes(projectId) ? current.filter((id) => id !== projectId) : [...current, projectId]);
  }
  const onLoginConfirmed = useCallback(() => {
    void client.getProviderStatuses().then(setProviders).catch((reason) => setProvidersError(message(reason)));
  }, [client]);
  function refreshProviders(): void { setProvidersLoading(true); setProvidersError(""); client.getProviderStatuses(true, true).then(setProviders).catch((reason) => setProvidersError(message(reason))).finally(() => setProvidersLoading(false)); }
  async function updateProviderCli(provider: string, version: string, release: string) {
    if (!client.updateProviderCli) return;
    setNotice("");
    await changeProvider(provider, async () => {
      const { statuses, before, after } = await client.updateProviderCli!(provider, version, release).catch(async (reason: unknown) => {
        // The updater may have replaced the CLI before failing, so the version on screen is read again.
        await client.getProviderStatuses(true, true).then(setProviders).catch(() => undefined);
        throw reason;
      });
      setNotice(after === null ? "O atualizador terminou, mas a versão da mesma instalação não pôde ser confirmada."
        : after === before ? `Atualizador concluído. A versão continua ${after}.`
        : `O CLI passou da versão ${before} para ${after}.`);
      return statuses;
    });
  }
  async function changeProvider(provider: string, operation: () => Promise<ProviderStatus[]>) {
    setProviderPending(provider); setProvidersError("");
    try { setProviders(await operation()); }
    catch (reason) { setProvidersError(message(reason)); }
    finally { setProviderPending(null); }
  }
  async function refresh() {
    setBusy(true);
    setError("");
    try {
      if (active === "git" || active === "orchestration" || active === "goals" || active === "automations" || active === "consumption") {
        setData(await client.getSnapshot());
        setGitRevision((revision) => revision + 1);
        return;
      }
      // Pull requests live on GitHub; a manual refresh asks for their current CI and review state too.
      const forge = await client.refreshPullRequests().catch(() => null);
      setData(await client.getSnapshot());
      setNotice(forge?.warnings[0] ? `Painel atualizado. Pull requests não foram lidos: ${forge.warnings[0]}` : "Painel atualizado.");
    } catch (reason) {
      setError(message(reason));
    } finally {
      setBusy(false);
    }
  }
  async function mutate<Result>(operation: () => Promise<Result>, success: string | ((result: Result) => string), onSuccess?: (result: Result) => void) {
    setBusy(true);
    setFormError("");
    setNotice("");
    try {
      const result = await operation();
      setDialog(null);
      try {
        setData(await client.getSnapshot());
        setError("");
      } catch {
        setError(
          "A ação foi concluída, mas o painel não pôde ser atualizado. Use Atualizar para carregar o estado atual.",
        );
      }
      onSuccess?.(result);
      // After onSuccess so a navigation it starts is already in location.hash and keeps the notice.
      setNotice(typeof success === "function" ? success(result) : success);
    } catch (reason) {
      setFormError(message(reason));
    } finally {
      setBusy(false);
    }
  }
  /**
   * Creating a worktree can take minutes. Once the host has claimed the task, its own screen shows the
   * progress and the Cancel button, so the dialog must not stay in front of it.
   */
  /**
   * The one main action of a failed task: continue with the same agent (reloading its conversation
   * when it can), or, when the last round never reached an agent, run it again with Automático.
   */
  function tryAgain(task: Task, run: Run | undefined) {
    void mutate(() => untilPreparing(task.id, run?.provider ? client.resumeTask(task.id) : client.retryTask(task.id).then(() => client.executeTask(task.id))),
      "Nova rodada solicitada. Acompanhe o andamento da tarefa.");
  }
  /** What a confirmed delivery step did, in the operator's words. */
  function deliveryNotice(done: TaskOutboundAction): string {
    if (done.status === "failed") return `Não deu certo: ${done.result ?? "veja o motivo abaixo."}`;
    return done.kind === "commit" ? "Commit feito." : done.kind === "push" ? "Branch enviada." : "Pull request aberto.";
  }
  /** "Commit, enviar e abrir PR": each step is recorded and runs only if the previous one worked. */
  async function deliverAll(taskId: string, input: { commit: { title: string; body: string; filesByDirectory: Record<string, string[]> }; pullRequest: { title: string; body?: string } }) {
    await mutate(async () => {
      const steps: Array<Parameters<ControlRoomClient["requestTaskAction"]>[1]> = [
        { kind: "commit", ...input.commit, confirmed: true },
        { kind: "push", confirmed: true },
        { kind: "pull_request", title: input.pullRequest.title, ...(input.pullRequest.body ? { body: input.pullRequest.body } : {}), confirmed: true },
      ];
      let last: TaskOutboundAction | undefined;
      for (const step of steps) {
        last = await client.requestTaskAction(taskId, step);
        if (last.status !== "completed") throw new Error(`${step.kind === "commit" ? "O commit" : step.kind === "push" ? "O envio" : "O pull request"} não foi concluído: ${last.result ?? "veja o motivo abaixo."}`);
      }
      return last!;
    }, "Commit feito, branch enviada e pull request aberto.");
  }
  function togglePin(task: Task) {
    void mutate(() => client.pinTask(task.id, !task.pinnedAt), task.pinnedAt ? "Tarefa desafixada." : "Tarefa fixada no topo do projeto.");
  }
  function removeTask(task: Task) {
    if (!window.confirm(`Excluir "${task.title}"? A conversa, as rodadas e os registros desta tarefa serão apagados e não podem ser recuperados. A branch, se houver, continua no repositório.`)) return;
    const leaving = taskRoute === task.id || publishRoute === task.id;
    void mutate(() => client.deleteTask(task.id), "Tarefa excluída.", () => { if (leaving) window.location.hash = projectHash(task.projectId).slice(1); });
  }
  const manageTask = (task: Task, compact = false) => <>
    <button type="button" className={compact ? "icon-button" : "text-button"} disabled={busy} onClick={() => togglePin(task)} aria-label={`${task.pinnedAt ? "Desafixar" : "Fixar"} ${task.title}`} title={task.pinnedAt ? "Desafixar" : "Fixar no topo do projeto"}>
      {task.pinnedAt ? <PinOff size={15} aria-hidden="true" /> : <Pin size={15} aria-hidden="true" />}{!compact && (task.pinnedAt ? " Desafixar" : " Fixar")}
    </button>
    <button type="button" className={`${compact ? "icon-button" : "text-button"} danger`} disabled={busy || task.status === "planning" || task.status === "running"} onClick={() => removeTask(task)} aria-label={`Excluir ${task.title}`} title={task.status === "running" || task.status === "planning" ? "Cancele a rodada antes de excluir" : "Excluir tarefa"}>
      <Trash2 size={15} aria-hidden="true" />{!compact && " Excluir"}
    </button>
  </>;
  async function exportCatalog() {
    setBusy(true); setFormError("");
    try {
      const { blob, fileName } = await client.exportCatalog();
      const url = URL.createObjectURL(blob);
      const link = document.createElement("a");
      link.href = url; link.download = fileName; document.body.append(link); link.click(); link.remove();
      window.setTimeout(() => URL.revokeObjectURL(url), 1_000);
      setNotice(`Exportado: ${skills.length} skill(s) e ${agentProfiles.length} agente(s) em ${fileName}.`);
    } catch (reason) { setFormError(message(reason)); }
    finally { setBusy(false); }
  }
  const catalogActions = <>
    <button type="button" className="secondary" disabled={busy} onClick={() => void exportCatalog()}><Download size={15} aria-hidden="true" /> Exportar</button>
    <button type="button" className="secondary" disabled={busy} onClick={() => open({ kind: "catalog-import" })}><Upload size={15} aria-hidden="true" /> Importar</button>
    <button type="button" className="secondary" disabled={busy} onClick={() => open({ kind: "catalog-undo" })}><Undo2 size={15} aria-hidden="true" /> Desfazer última importação</button>
  </>;
  async function untilPreparing(taskId: string, request: Promise<unknown>): Promise<void> {
    let settled = false;
    const finished = request.finally(() => { settled = true; });
    const preparing = (async () => {
      while (!settled) {
        await new Promise((resolve) => window.setTimeout(resolve, 1_000));
        if (settled) break;
        const snapshot = await client.getSnapshot().catch(() => null);
        if (snapshot?.tasks.find((task) => task.id === taskId)?.status === "planning") return;
      }
      await finished;
    })();
    // A later failure reaches the task screen through the execution itself.
    preparing.catch(() => undefined);
    await Promise.race([finished, preparing]);
  }
  function submitProject(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const fields = new FormData(event.currentTarget);
    if (dialog?.kind === "edit-project") {
      const editing = dialog.project;
      void mutate(() => client.updateProject(editing.id, { name: String(fields.get("name")),
        directories: projectDirectories.map((directory) => directory.id ? { id: directory.id, name: directory.name } : { name: directory.name, path: directory.path }) }), "Projeto atualizado.");
      return;
    }
    void mutate(
      () =>
        client.registerProject({
          name: String(fields.get("name")),
          directories: projectDirectories,
        }),
      "Projeto cadastrado. Ele já está disponível para novas tarefas.",
    );
  }
  /** Ajustar on a coordinator card: the detailed form, filled with the proposal, then tied back to the card. */
  const [composerDraft, setComposerDraft] = useState<{ conversationId: string; proposal: TaskProposal } | null>(null);
  useEffect(() => { if (taskRoute !== "new") setComposerDraft(null); }, [taskRoute]);
  function adjustProposal(conversationId: string, proposal: TaskProposal) {
    setComposerDraft({ conversationId, proposal });
    setProjectFilter(proposal.projectId);
    window.location.hash = "/tasks/new";
  }
  function executeProposal(conversationId: string, proposal: TaskProposal, options?: { imageIds?: string[]; provider: string }) {
    void mutate(() => options ? client.executeProposal(conversationId, proposal.id, options) : client.executeProposal(conversationId, proposal.id), (result) => result.executionError ? "Tarefa criada e salva na fila." : result.task.waitingForSlot ? "Tarefa na fila de execução." : `"${proposal.title}": o agente já começou.`,
      (result) => { if (result.executionError) setError(`A tarefa foi criada, mas o agente não começou: ${result.executionError}`); });
  }
  function submitTask(input: CreateTaskInput, execute: TaskExecuteRequest | null) {
    const draft = composerDraft;
    if (draft) setComposerDraft(null);
    void mutate(async () => {
      const created = await client.createTask(input, execute);
      if (draft) await client.linkProposal(draft.conversationId, draft.proposal.id, created.id).catch(() => undefined);
      return created;
    }, (task) => !execute ? "Tarefa salva na fila."
      : task.status === "waiting_approval" ? "Tarefa criada. Ela usa mais de uma pasta: aprove o escopo para o agente começar."
      : task.executionError ? "Tarefa criada e salva na fila." : task.waitingForSlot ? "Tarefa na fila de execução." : "Tarefa criada. O agente já começou.", (task) => {
      setProjectFilter(task.projectId);
      setQuery("");
      openTask(task.id);
      if (task.executionError) setError(`A tarefa foi criada, mas o agente não começou: ${task.executionError}`);
    });
  }
  function submitComparison(input: CreateTaskInput, rivals: string[]) {
    void mutate(() => client.startComparison(input, rivals), "Comparação criada. Acompanhe o andamento de cada provedor aqui.", (started) => {
      setProjectFilter(input.projectId);
      window.location.hash = `/comparisons/${encodeURIComponent(started.comparisonId)}`;
      if (started.errors[0]) setError(`Uma das versões não começou e ficou na fila: ${started.errors[0].error}`);
    });
  }
  function submitRelatedTask(event: FormEvent<HTMLFormElement>, task: Task) {
    event.preventDefault();
    const targetDirectoryId = task.targetDirectoryId ?? task.directoryIds[0];
    if (!targetDirectoryId) { setFormError("A tarefa original não possui um diretório válido para herdar."); return; }
    const fields = new FormData(event.currentTarget);
    void mutate(
      () => client.createTask({ projectId: task.projectId, targetDirectoryId, directoryIds: task.directoryIds.length ? task.directoryIds : [targetDirectoryId], title: String(fields.get("title")), prompt: String(fields.get("prompt")), priority: task.priority, kind: task.kind }),
      "Tarefa relacionada criada com o mesmo contexto.",
      (related) => openTask(related.id),
    );
  }
  const projects = data?.projects ?? [];
  const tasks = data?.tasks ?? [];
  const approvals = data?.approvals ?? [];
  const selectedTask = tasks.find((task) => task.id === taskRoute);
  const selectedAutonomy = useAutonomy(client, selectedTask?.projectId, selectedTask?.areaId);
  const missingTaskRoute = data && !selectedTask && taskRoute !== "new" ? taskRoute : null;
  const [checkedTaskRoute, setCheckedTaskRoute] = useState<string | null>(null);
  useEffect(() => {
    setCheckedTaskRoute(null);
    if (!missingTaskRoute) return;
    let alive = true;
    setError("");
    client.getSnapshot().then((snapshot) => {
      if (alive) setData(snapshot);
    }).catch((reason) => {
      if (alive) setError(message(reason));
    }).finally(() => {
      if (alive) setCheckedTaskRoute(missingTaskRoute);
    });
    return () => { alive = false; };
  }, [client, missingTaskRoute]);
  const showTaskResult = selectedTask?.status === "completed" && !publishRoute && !conversationRoute;
  const selectedApproval = approvals.find((approval) => approval.taskId === selectedTask?.id);
  const taskViewHeading = useRef<HTMLHeadingElement>(null);
  const taskViewReady = taskRoute !== null && data !== null;
  useEffect(() => {
    if (taskViewReady) taskViewHeading.current?.focus();
  }, [taskRoute, taskViewReady, selectedTask?.id, hash]);
  useEffect(() => { setFormError(""); }, [taskRoute]);
  const filteredTasks = tasks
    .filter(
      (task) =>
        (projectFilter === "all" || task.projectId === projectFilter) &&
        `${task.title} ${task.id}`
          .toLocaleLowerCase()
          .includes(query.toLocaleLowerCase()),
    )
    .sort(
      (a, b) =>
        priorityOrder[a.priority] - priorityOrder[b.priority] ||
        a.createdAt.localeCompare(b.createdAt),
    );
  const nextTasks = filteredTasks.filter((task) => task.status === "queued");
  const projectName = (id: string) =>
    projects.find((project) => project.id === id)?.name ??
    "Projeto indisponível";
  const directoryName = (task: Task) => projects.find((project) => project.id === task.projectId)?.directories.find((directory) => directory.id === task.targetDirectoryId)?.name ?? "Diretório indisponível";
  const directoryNames = (task: Task) => projects.find((project) => project.id === task.projectId)?.directories.filter((directory) => task.directoryIds.includes(directory.id)).map((directory) => directory.name).join(", ") ?? "Diretório indisponível";
  const latestRunForTask = (taskId: string) => data?.runs.find((run) => run.taskId === taskId);
  const latestLogForRun = (runId: string) => data?.logs.filter((log) => log.executionId === runId).at(-1);
  const selectedRun = selectedTask && latestRunForTask(selectedTask.id);
  // Runs come newest first; a conversation reads oldest first. The newest one is the turn already on screen.
  const selectedPreviousRuns = selectedTask ? (data?.runs ?? []).filter((run) => run.taskId === selectedTask.id).slice(1).reverse() : [];
  const placed = (task: Task) => placeTask(task, data?.runs ?? [], data?.actions ?? [], data?.pullRequests ?? []);
  const projectsWithTasks = projects.map((project) => ({ project, cards: tasks.filter((task) => task.projectId === project.id).map(placed) }));
  const inbox = data ? needsYou(data) : [];
  const waitingGoals = goalAttention ?? [];
  const waitingCount = inbox.length + waitingGoals.length;
  const [permissionVersion, setPermissionVersion] = useState(0);
  // Polled only where they can be answered, so the host is not asked for every live run all the time.
  const pendingPermissions = usePendingPermissions(client, active === "inbox" && !taskRoute ? data?.runs ?? [] : [], tasks, 3_000, permissionVersion);
  function answerPermission(executionId: string, permissionId: string, optionId: string) {
    void mutate(() => client.respondPermission(executionId, permissionId, optionId), "Decisão enviada ao agente.", () => setPermissionVersion((value) => value + 1));
  }
  function decideScope(taskId: string, decision: "approve" | "reject") {
    void mutate(() => client.decideApproval(taskId, decision), decision === "approve" ? "Pastas aprovadas. A tarefa voltou à fila." : "Tarefa cancelada.");
  }
  const pendingPublications = (taskId: string) => (data?.actions ?? []).filter((action) => action.taskId === taskId && action.status === "pending").length;
  const selectedActions = selectedTask ? (data?.actions ?? []).filter((action) => action.taskId === selectedTask.id) : [];
  const selectedPullRequests = selectedTask ? (data?.pullRequests ?? []).filter((request) => request.taskId === selectedTask.id) : [];
  const selectedTargetIsGit = projects.find((project) => project.id === selectedTask?.projectId)?.directories
    .some((directory) => directory.id === selectedTask?.targetDirectoryId && directory.isGitRepository) ?? false;
  const selectedTaskFinished = selectedTask?.status === "completed" || selectedTask?.status === "failed";
  const taskSidePanel = selectedTask && data ? <TaskSidePanel task={selectedTask} project={projects.find((project) => project.id === selectedTask.projectId)}
    runs={data.runs.filter((run) => run.taskId === selectedTask.id)} providers={providers}
    siblings={selectedTask.comparisonId ? tasks.filter((task) => task.comparisonId === selectedTask.comparisonId && task.id !== selectedTask.id).map((task) => ({ task, runs: data.runs.filter((run) => run.taskId === task.id) })) : []}
    actions={selectedActions} pullRequests={selectedPullRequests}
    profile={agentProfiles.find((agent) => agent.id === selectedTask.agentProfileId)} skills={skills} /> : null;
  const pageTitle: Record<Exclude<PageRoute, "not-found">, [string, string]> = {
    git: ["Central Git", "Consulte as alterações locais e os últimos 30 commits da pasta original do projeto."],
    orchestration: ["Orquestração", "Acompanhe as coordenações de modelos, o que espera por você e o histórico."],
    goals: ["Metas", "Planeje objetivos maiores e acompanhe cada etapa, com você no controle."],
    automations: ["Automações", "Agende análises somente leitura e acompanhe cada execução."],
    consumption: ["Central de Consumo", "Tokens registrados pelo Eleazar e, à parte, as cotas das suas contas."],
    chat: ["Chat", ""], settings: ["Configurações", ""], overview: ["Início", ""], inbox: ["Precisa de você", "Tudo o que espera uma decisão sua, em todos os projetos: permissões, pastas, entregas e erros."], skills: ["Skills", "Instruções reutilizáveis que qualquer agente pode seguir."], agents: ["Agentes", "Defina a função, as instruções e as skills que acompanham cada tarefa."], projects: ["Projetos", "Cadastre e acompanhe as pastas do workspace."], tasks: ["Fila de tarefas", "Priorize, execute e acompanhe o próximo trabalho."], executions: ["Histórico", "Cada rodada de um agente numa tarefa, com o resultado."], approvals: ["Precisa de você", ""], providers: ["Provedores", "Conecte suas contas, consulte versões e escolha quem participa do Automático."], logs: ["Histórico", "Registros recentes do núcleo local."]
  };
  const newConversationHash = () => {
    const space = projectView?.section === "chat" ? "code" : chatView?.space;
    return space ? `#/chat?space=${space}` : preferredChatHash();
  };
  const commandItems: CommandItem[] = [
    { id: "action-new-conversation", group: "Ações", label: "Nova conversa", hint: "N", keywords: "chat coordenador pedido", icon: Plus, run: () => { window.location.hash = newConversationHash(); } },
    { id: "action-new-general-chat", group: "Ações", label: "Nova conversa (Chat)", keywords: "chat geral", icon: Plus, run: () => { window.location.hash = "/chat?space=chat"; } },
    { id: "action-new-task", group: "Ações", label: "Tarefa detalhada", hint: "Formulário completo", keywords: "nova tarefa formulario", icon: ListTodo, run: () => { window.location.hash = "/tasks/new"; } },
    { id: "page-inbox", group: "Ir para", label: "Precisa de você", hint: waitingCount ? `${waitingCount} item(ns)` : undefined, keywords: "aprovacoes permissoes", icon: Inbox, run: () => navigate("inbox") },
    { id: "action-new-project", group: "Ações", label: "Cadastrar projeto", hint: "Adicionar pastas do workspace", icon: FolderGit2, run: () => open({ kind: "project" }) },
    { id: "action-shortcuts", group: "Ações", label: "Atalhos de teclado", hint: "?", keywords: "teclado ajuda", icon: Keyboard, run: () => setShortcutsOpen(true) },
    { id: "action-notifications", group: "Ações", label: notificationsOn ? "Desativar notificações" : "Ativar notificações do navegador", keywords: "avisos alerta", icon: notificationsOn ? BellOff : Bell, run: () => void toggleNotifications() },
    { id: "action-theme", group: "Ações", label: theme === "dark" ? "Ativar modo claro" : "Ativar modo escuro", keywords: "tema cores", icon: theme === "dark" ? Sun : Moon, run: () => setTheme((value) => value === "dark" ? "light" : "dark") },
    ...navigation.map((item) => ({ id: `page-${item.id}`, group: "Ir para", label: item.label, icon: item.icon, run: () => navigate(item.id) })),
    ...Object.entries(settingsPages).map(([id, label]) => ({ id: `page-${id}`, group: "Ir para", label, keywords: "configuracoes", icon: id === "providers" ? PlugZap : id === "agents" ? Bot : BookOpen, run: () => navigate(id as PageRoute) })),
    ...projects.map((project) => ({ id: `project-${project.id}`, group: "Projetos", label: project.name, hint: `${tasks.filter((task) => task.projectId === project.id).length} tarefa(s)`, keywords: project.directories.map((directory) => `${directory.name} ${directory.path}`).join(" "), icon: FolderGit2, run: () => showProjectTasks(project.id) })),
    ...[...tasks].sort((a, b) => b.createdAt.localeCompare(a.createdAt)).map((task) => ({ id: `task-${task.id}`, group: "Tarefas", label: task.title, hint: `${projectName(task.projectId)} · ${statuses[task.status]}`, keywords: task.id, icon: ListTodo, run: () => openTask(task.id) })),
  ];
  // Where the operator is, from the workspace down to the current screen; every level but the last is a link.
  const tasksCrumb: Crumb = { label: "Tarefas", href: "#/tasks" };
  // A task lives in its project: the trail goes Projetos > project > task, and back leads to the project.
  const projectsCrumb: Crumb = { label: "Projetos", href: "#/projects" };
  const projectCrumb = (projectId: string): Crumb => ({ label: projectName(projectId), href: projectHash(projectId), onClick: () => setProjectFilter(projectId) });
  const taskCrumbs = (task: Task | undefined, title: string | undefined, current: boolean): Crumb[] => task
    ? [projectsCrumb, projectCrumb(task.projectId), current ? { label: task.title } : { label: task.title, href: `#/tasks/${encodeURIComponent(task.id)}` }]
    : [tasksCrumb, { label: title ?? "Tarefa" }];
  const filesTask = filesRoute ? tasks.find((task) => task.id === filesRoute.taskId) : undefined;
  const viewedProject = projectView ? projects.find((project) => project.id === projectView.projectId) : undefined;
  const crumbs: Crumb[] = projectView ? [{ label: "Projetos", href: "#/projects" }, viewedProject ? { label: viewedProject.name, href: projectHash(viewedProject.id) } : { label: "Projeto" },
      ...(projectView.section === "files" ? [{ label: "Arquivos" }] : projectView.section === "terminal" ? [{ label: "Terminal" }] : projectView.section === "chat" ? [{ label: "Chat" }] : projectView.section === "brief" ? [{ label: "Memória" }] : [])]
    : comparisonId ? [tasksCrumb, { label: "Comparação de provedores" }]
    : filesRoute ? [...taskCrumbs(filesTask, undefined, false), { label: "Arquivos" }]
    : publishRoute ? [...taskCrumbs(selectedTask, undefined, false), { label: "Entregar" }]
    : conversationRoute && selectedTask?.status === "completed" ? [...taskCrumbs(selectedTask, undefined, false), { label: "Conversa" }]
    : executionRoute ? [...(executionDetail ? taskCrumbs(tasks.find((task) => task.id === executionDetail.task.id) ?? executionDetail.task, undefined, false) : [{ label: "Rodadas", href: "#/executions" }]), { label: "Rodada" }]
    : taskRoute === "new" ? [tasksCrumb, { label: "Tarefa detalhada" }]
    : taskRoute ? taskCrumbs(selectedTask, undefined, true)
    : active === "not-found" ? [{ label: "Página não encontrada" }]
    : active === "chat" ? [{ label: "Chat" }]
    : settingsPages[active] ? [{ label: "Configurações", href: "#/settings" }, { label: settingsPages[active]! }]
    : active === "settings" && setting.id !== "interface" ? [{ label: "Configurações", href: "#/settings" }, { label: setting.label }]
    : active === "inbox" ? [{ label: "Precisa de você" }]
    : goalId ? [{ label: "Metas", href: "#/goals" }, { label: "Meta" }]
    : [{ label: navigation.find((item) => item.pages.includes(active))?.label ?? "" }];
  blocksShortcuts.current = Boolean(dialog) || paletteOpen || shortcutsOpen;
  onShortcut.current = (action) => {
    const taskId = taskRoute && taskRoute !== "new" ? taskRoute : filesRoute?.taskId;
    switch (action) {
      case "help": setShortcutsOpen(true); break;
      case "palette": setPaletteOpen(true); break;
      case "new-task": window.location.hash = newConversationHash(); break;
      case "go-chat": navigate("chat"); break;
      case "go-settings": navigate("settings"); break;
      case "go-inbox": navigate("inbox"); break;
      case "go-tasks": navigate("tasks"); break;
      case "go-executions": navigate("executions"); break;
      case "go-projects": navigate("projects"); break;
      case "go-providers": navigate("providers"); break;
      case "tab-conversation": if (taskId) window.location.hash = taskTabHash(taskId, "conversation"); break;
      case "tab-files": if (taskId) window.location.hash = fileExplorerHash(taskId).slice(1); break;
      case "tab-publish": if (taskId) window.location.hash = `/tasks/${encodeURIComponent(taskId)}/publish`; break;
    }
  };
  async function toggleNotifications() {
    if (notificationsOn) { setNotificationsOn(false); setNotice("Notificações do navegador desativadas."); return; }
    const support = notificationSupport();
    if (support === "unsupported") { setNotice("Este navegador não oferece notificações."); return; }
    const permission = support === "granted" ? support : await window.Notification.requestPermission();
    if (permission === "granted") { setNotificationsOn(true); setNotice("Notificações ativadas: avisaremos quando algo precisar de você ou uma rodada terminar."); }
    else setNotice("O navegador bloqueou as notificações. Libere-as nas configurações do site para ativar.");
  }
  const backCrumb: Crumb | undefined = (active === "chat" || active === "overview") && !taskRoute && !executionRoute && !filesRoute ? undefined
    : [...crumbs].reverse().slice(1).find((crumb) => crumb.href) ?? { label: "Chat", href: "#/chat" };
  function finishWelcome(value: InterfacePreference) {
    setInterfacePreference(value);
    document.getElementById("chat-title")?.focus();
  }
  return (
    <div className={`shell ${collapsed ? "sidebar-collapsed" : ""}`} data-interface={interfacePreference?.mode ?? "technical"} style={{ "--workspace-nav-width": `${navigationPanel.width}px` } as CSSProperties}>
      <a className="skip-link" href="#main" onClick={(event) => { event.preventDefault(); document.getElementById("main")?.focus(); }}>
        Ir para o conteúdo
      </a>
      <aside className="sidebar" id="workspace-navigation">
        <div className="sidebar-heading">
          <a className="brand" href="#/overview" aria-label="Eleazar · Início" title="Eleazar · em homenagem ao regente Eleazar de Carvalho">
            <span className="brand-symbol" style={{ backgroundImage: `url("${markUrl}")` }} aria-hidden="true" />
            <span>Eleazar</span>
          </a>
          <button className="sidebar-toggle" type="button" aria-label={collapsed ? "Expandir menu" : "Recolher menu"} aria-controls="workspace-navigation" aria-expanded={!collapsed} onClick={() => (narrow ? setNarrowCollapsed : setDesktopCollapsed)((value) => !value)}>{collapsed ? <PanelLeftOpen size={18} /> : <PanelLeftClose size={18} />}</button>
        </div>
        <a className="sidebar-new" href={newConversationHash()} aria-label="Nova conversa" aria-current={chatView && !chatView.conversationId ? "page" : undefined} title="Nova conversa">
          <Plus size={19} aria-hidden="true" />
          <span>Nova conversa</span>
        </a>
        <a className={`sidebar-inbox ${active === "inbox" ? "active" : ""} ${waitingCount ? "has-items" : ""}`} href="#/inbox" aria-label="Precisa de você" aria-current={active === "inbox" ? "location" : undefined} title={collapsed ? "Precisa de você" : undefined}>
          <Inbox size={17} aria-hidden="true" />
          <span>Precisa de você</span>
          {waitingCount > 0 && <b className="nav-count" aria-label={`${waitingCount} item(ns)`}>{waitingCount}</b>}
        </a>
        <nav aria-label="Navegação principal">
          <div className="sidebar-group">
          {navigation.map((item) => {
            const current = item.pages.includes(active);
            return (
              <a
                key={item.id}
                href={`#/${item.id}`}
                className={current ? "active" : ""}
                aria-current={current ? "location" : undefined}
                aria-label={item.label}
                title={collapsed ? item.label : undefined}
              >
                <item.icon size={17} aria-hidden="true" />
                <span>{item.label}</span>
              </a>
            );
          })}
          </div>
        </nav>
        {projectsWithTasks.length > 0 && (
          <nav className="sidebar-projects" aria-label="Projetos e tarefas">
            <span className="sidebar-section">Projetos</span>
            {projectsWithTasks.map(({ project, cards }) => {
              const open = focusedChat ? chatExpandedProjects.includes(project.id) : !collapsedProjects.includes(project.id);
              const visible = pinnedFirst(cards.filter((card) => card.place !== "archive"));
              const listId = `sidebar-project-${project.id}`;
              return (
                <div key={project.id} className="sidebar-project">
                  <div className="sidebar-project-row">
                    <button type="button" className="sidebar-project-toggle" aria-expanded={open} aria-controls={listId} aria-label={`${open ? "Recolher" : "Expandir"} ${project.name}`} onClick={() => toggleProject(project.id)}>
                      {open ? <ChevronDown size={14} aria-hidden="true" /> : <ChevronRight size={14} aria-hidden="true" />}
                    </button>
                    <a className="sidebar-project-name" href={projectHash(project.id)} title={`Abrir ${project.name}`} aria-current={projectView?.projectId === project.id ? "page" : undefined} onClick={() => setProjectFilter(project.id)}>
                      <FolderGit2 size={15} aria-hidden="true" /> <span>{project.name}</span>
                    </a>
                  </div>
                  {open && <div id={listId} className="sidebar-project-tasks">
                    {visible.slice(0, sidebarTaskLimit).map(({ task, place, fact }) => (
                      <a key={task.id} href={`#/tasks/${encodeURIComponent(task.id)}`} aria-current={taskRoute === task.id || filesRoute?.taskId === task.id || executionDetail?.task.id === task.id && executionRoute ? "page" : undefined} title={`${task.title} · ${fact}`}>
                        <span className={`lane-dot lane-${place}`} aria-hidden="true" />
                        <span className="sidebar-task-title">{task.title}</span>
                        {task.pinnedAt && <Pin size={12} className="pin-mark" aria-label="Fixada" />}
                      </a>
                    ))}
                    {visible.length > sidebarTaskLimit && <a className="sidebar-more" href={projectHash(project.id)} onClick={() => setProjectFilter(project.id)}><span>Ver todas ({visible.length})</span></a>}
                    {visible.length === 0 && <span className="sidebar-empty">Nenhuma tarefa ativa</span>}
                  </div>}
                </div>
              );
            })}
          </nav>
        )}
        <div className="sidebar-bottom">
          <div className="local-indicator">
            <span className="dot green" />
            Modo local · API loopback
          </div>
        </div>
      </aside>
      {!collapsed && !narrow && <WorkspaceSplitter {...navigationPanel} className="workspace-nav-splitter" controls="workspace-navigation" label="Redimensionar navegação" />}
      <div className="content">
        <header className="topbar">
          {backCrumb && <a className="topbar-back" href={backCrumb.href} onClick={backCrumb.onClick} aria-label={`Voltar para ${backCrumb.label}`} title={`Voltar para ${backCrumb.label}`}><ArrowLeft size={16} aria-hidden="true" /></a>}
          <nav aria-label="Você está em" className="breadcrumbs">
            <ol>
              <li><a href="#/overview">Workspace</a></li>
              {crumbs.map((crumb, index) => (
                <li key={`${index}-${crumb.label}`}>
                  <ChevronRight size={14} aria-hidden="true" />
                  {crumb.href && index < crumbs.length - 1
                    ? <a href={crumb.href} onClick={crumb.onClick}>{crumb.label}</a>
                    : <strong aria-current="location">{crumb.label}</strong>}
                </li>
              ))}
            </ol>
          </nav>
          <button type="button" className="command-trigger" onClick={() => setPaletteOpen(true)} aria-keyshortcuts="Control+K" title="Buscar tarefas, projetos e telas (Ctrl+K)">
            <Search size={15} aria-hidden="true" />
            <span>Buscar ou ir para…</span>
            <kbd>Ctrl K</kbd>
          </button>
        </header>
        {(setting.id !== "diagnostics" || !data) && <HostDiagnostics host={host} detailed={false} />}
        <BudgetAlerts client={client} projects={projects} />
        {paletteOpen && <CommandPalette items={commandItems} onClose={() => setPaletteOpen(false)} />}
        {filesRoute ? <FileExplorerPage key={filesRoute.taskId} client={client} initial={filesRoute}
          task={tasks.find((task) => task.id === filesRoute.taskId)}
          project={projects.find((project) => project.id === tasks.find((task) => task.id === filesRoute.taskId)?.projectId)}
          tabs={<TaskTabs taskId={filesRoute.taskId} active="files" hasResult={filesTask?.status === "completed"} pendingPublications={pendingPublications(filesRoute.taskId)} />}
          onBack={() => openTask(filesRoute.taskId)} /> : executionRoute ? <ExecutionResultPage client={client} onSessionChanged={refreshSession} detail={executionDetail} loading={executionLoading} error={executionError} onBack={() => executionDetail ? openTask(executionDetail.task.id) : backToDashboard()} onSelect={openExecution} onCreateRelated={(task) => open({ kind: "related", task })} /> : <main id="main" className="loading-host" tabIndex={-1}>
           {busy && !dialog && data && <LoadingOverlay label="Aguarde…" />}
           {chatView ? (
             <section className="chat-workspace">
               <div className="feedback" role="status">{notice}</div>
               {error && <div className="error" role="alert">{error}</div>}
               {formError && !dialog && <div className="error" role="alert">{formError}</div>}
               {data && !chatView.conversationId && !interfacePreference && !projects.length && <InterfaceWelcome onSave={finishWelcome} onSkip={finishWelcome} />}
               {data && !chatView.conversationId && interfacePreference?.mode === "guided" && <WorkspaceGuide projects={projects} providers={providers}
                 providersLoading={providersLoading} providersError={providersError} onAddProject={() => open({ kind: "project" })} />}
               <ChatPage client={client} conversationId={chatView.conversationId} requestedSpace={chatView.space} busy={busy}
                 facts={{ projects, tasks, runs: data?.runs ?? [], actions: data?.actions ?? [], pullRequests: data?.pullRequests ?? [], providers }}
                 onExecute={executeProposal} onAdjust={adjustProposal} onError={setError} onMissingTasks={refreshSession} onMissingConversation={hash === resumedHash ? resumeMissingChat : undefined} />
             </section>
           ) : projectView ? (
             <section className="task-workspace project-workspace">
               <div className="feedback" role="status">{notice}</div>
               {error && <div className="error" role="alert">{error}</div>}
               {formError && !dialog && <div className="error" role="alert">{formError}</div>}
               {!data ? <div className="loading-area page"><LoadingOverlay label="Carregando projeto…" /></div>
                 : viewedProject ? <ProjectPage client={client} project={viewedProject} section={projectView.section}
                     location={{ ...(projectView.directoryId ? { directoryId: projectView.directoryId } : {}), ...(projectView.path ? { path: projectView.path } : {}), ...(projectView.areaId ? { areaId: projectView.areaId } : {}) }}
                     cards={tasks.filter((task) => task.projectId === viewedProject.id).map(placed)} statusLabel={(card) => card.task.waitingForSlot ? "Na fila" : statuses[card.task.status]}
                     actions={<>
                       <button type="button" className="secondary" disabled={busy} onClick={() => open({ kind: "edit-project", project: viewedProject })}><Pencil size={15} aria-hidden="true" /> Editar projeto</button>
                       <a className="primary" href="#/tasks/new" onClick={() => setProjectFilter(viewedProject.id)}><Plus size={16} aria-hidden="true" /> Nova tarefa</a>
                     </>}
                     taskActions={(card) => manageTask(card.task, true)}
                     settings={<>
                       {viewedProject.directories.every((directory) => directory.isGitRepository) ? <label className="project-isolation">
                         Onde o agente trabalha
                         <Select<ProjectIsolation> value={viewedProject.isolation} disabled={busy} aria-label={`Onde o agente trabalha em ${viewedProject.name}`}
                           onChange={(isolation) => { void mutate(() => client.updateProjectIsolation(viewedProject.id, isolation), `${viewedProject.name}: as próximas rodadas usarão "${isolationLabels[isolation]}".`); }}
                           options={[{ value: "worktree", label: `${isolationLabels.worktree} (padrão)` }, { value: "direct", label: isolationLabels.direct }]} />
                         <small>{viewedProject.isolation === "worktree" ? (interfacePreference?.mode === "guided" ? "Cada tarefa edita uma cópia separada. Você pode revisar as mudanças antes de aplicá-las à pasta original." : "Cada tarefa trabalha numa cópia separada, com branch própria; seus arquivos ficam intactos até você entregar.") : "Os agentes alteram a pasta original, uma tarefa por vez. Faça uma cópia antes se precisar voltar atrás."}</small>
                       </label> : <p className="project-isolation-note">Há pasta sem Git: o agente edita os arquivos originais. O Eleazar não pode desfazer automaticamente; faça uma cópia antes.</p>}
                       <label className="project-auto-delegate scope-option">
                         <input type="checkbox" checked={Boolean(viewedProject.autoDelegate)} disabled={busy}
                           onChange={(event) => { const on = event.target.checked; void mutate(() => client.updateProjectAutoDelegate(viewedProject.id, on), on ? `${viewedProject.name}: as propostas do coordenador começam sem perguntar.` : `${viewedProject.name}: as propostas voltam a esperar o seu Executar.`); }} />
                         Delegar sem perguntar
                       </label>
                       <small>{viewedProject.autoDelegate ? "As tarefas que o coordenador propõe para este projeto começam na hora, sem esperar o Executar no card." : "Desligado: cada tarefa que o coordenador propõe espera o seu Executar."}</small>
                     </>}
                     terminal={<ProjectTerminal key={viewedProject.id} client={client} project={viewedProject} />}
                     chat={<ChatPage client={client} conversationId={projectView.conversationId ?? null} busy={busy} projectId={viewedProject.id}
                       facts={{ projects, tasks, runs: data?.runs ?? [], actions: data?.actions ?? [], pullRequests: data?.pullRequests ?? [], providers }}
                       onExecute={executeProposal} onAdjust={adjustProposal} onError={setError} onMissingTasks={refreshSession} onMissingConversation={hash === resumedHash ? resumeMissingChat : undefined} />} />
                 : <div className="empty">Projeto não encontrado. <a className="text-button" href="#/projects">Voltar aos projetos</a></div>}
             </section>
           ) : comparisonId ? (
             <section className="task-workspace comparison-workspace" aria-labelledby="comparison-title">
               <header className="task-workspace-heading">
                 <span className="eyebrow">Comparação de provedores</span>
                 <h1 id="comparison-title" tabIndex={-1}>{tasks.find((task) => task.comparisonId === comparisonId)?.title.replace(/ · [^·]+$/, "") ?? "Comparação"}</h1>
               </header>
               <div className="feedback" role="status">{notice}</div>
               {error && <div className="error" role="alert">{error}</div>}
               {formError && <div className="error" role="alert">{formError}</div>}
               {!data ? <div className="loading-area page"><LoadingOverlay label="Carregando comparação…" /></div>
                 : <ComparisonPage client={client} comparisonId={comparisonId} tasks={tasks} runs={data.runs} busy={busy} statusLabel={(task) => task.waitingForSlot ? "Na fila" : statuses[task.status]}
                     onChoose={(taskId) => void mutate(() => client.chooseComparisonAttempt(comparisonId, taskId), "Versão escolhida. As outras foram deixadas de lado, com as branches preservadas.", () => openTask(taskId))} />}
             </section>
           ) : taskRoute ? (
             <section className={`task-workspace${taskSidePanel && contextOpen ? " with-side" : ""}`} aria-labelledby="task-workspace-title"
               style={{ "--workspace-context-width": `${contextPanel.width}px` } as CSSProperties}>
               <header className="task-workspace-heading">
                 <span className="eyebrow">{selectedTask ? projectName(selectedTask.projectId) : "Tarefas"}</span>
                 <h1 id="task-workspace-title" ref={taskViewHeading} tabIndex={-1}>{taskRoute === "new" ? "O que você quer fazer?" : selectedTask?.title ?? "Tarefa"}</h1>
                 {selectedTask && <div className="task-heading-actions">{manageTask(selectedTask)}</div>}
               </header>
               {selectedTask && <div className="workspace-task-toolbar">
                 <TaskTabs taskId={selectedTask.id} active={publishRoute ? "publish" : showTaskResult ? "result" : "conversation"} hasResult={selectedTask.status === "completed"} pendingPublications={pendingPublications(selectedTask.id)} />
                 {taskSidePanel && <button type="button" className="secondary workspace-context-toggle" aria-expanded={contextOpen} aria-controls="workspace-task-context" onClick={() => (compactTask ? setContextCompact : setContextDesktop)((value) => !value)}>
                   {contextOpen ? <PanelRightClose size={16} aria-hidden="true" /> : <PanelRightOpen size={16} aria-hidden="true" />} Contexto
                 </button>}
               </div>}
               <div className="task-layout">
               {taskSidePanel && <div id="workspace-task-context" className="workspace-task-context" hidden={!contextOpen}>
                 {!compactTask && contextOpen && <WorkspaceSplitter {...contextPanel} className="workspace-context-splitter" controls="workspace-task-context" label="Redimensionar contexto da tarefa" edge="left" />}
                 {taskSidePanel}
               </div>}
               <div className="task-main">
               <div className="feedback" role="status">{notice}</div>
               {error && <div className="error" role="alert">{error} <button className="text-button" disabled={busy} onClick={() => void refresh()}>Atualizar</button></div>}
               {!data ? (
                 !error && <div className="loading-area page"><LoadingOverlay label="Carregando tarefas…" /></div>
               ) : taskRoute === "new" ? (
                 <TaskComposer client={client} key={composerDraft?.proposal.id ?? "blank"} draft={composerDraft?.proposal} projects={projects} initialProjectId={projectFilter} busy={busy} error={formError} onSubmit={submitTask} onRegisterProject={() => open({ kind: "project" })}
                   providers={providers} loadModels={(provider, directoryId) => client.getProviderConfig(provider, directoryId).then((config) => config.models)}
                   agents={providers.filter((provider) => provider.preferences.enabled && provider.available && provider.authenticated !== false && provider.roles.implementer).map((provider) => ({ id: provider.provider, label: provider.label }))}
                   onCompare={submitComparison} templates={templates} agentProfiles={agentProfiles} skills={skills}
                   onSaveTemplate={(input) => void mutate(() => client.createTemplate(input), `Modelo "${input.name}" salvo. Ele aparece em "Começar de um modelo".`, (saved) => setTemplates((current) => [...current, saved].sort((a, b) => a.name.localeCompare(b.name, "pt-BR"))))}
                   onDeleteTemplate={(template) => { if (window.confirm(`Excluir o modelo "${template.name}"? As tarefas já criadas com ele não mudam.`)) void mutate(() => client.deleteTemplate(template.id), "Modelo excluído.", setTemplates); }} />
                ) : selectedTask && showTaskResult ? (
                  <TaskResult client={client} task={selectedTask} run={selectedRun} actions={selectedActions} pullRequests={selectedPullRequests}
                    canPrepareDelivery={Boolean(selectedTask.branch || (!selectedTask.usesWorktree && client.getDirectPublishing && selectedTargetIsGit))} />
                ) : selectedTask ? (
                 <TaskWorkspace
                   view={publishRoute ? "publish" : "conversation"}
                   back={{ href: projectHash(selectedTask.projectId), label: `Voltar a ${projectName(selectedTask.projectId)}` }}
                   client={client}
                   onSessionChanged={refreshSession}
                   task={selectedTask}
                   statusLabel={statuses[selectedTask.status]}
                   projectName={projectName(selectedTask.projectId)}
                   directoryName={directoryName(selectedTask)}
                   scopeNames={directoryNames(selectedTask)}
                   run={selectedRun}
                  previousRuns={selectedPreviousRuns}
                   latestLog={selectedRun && latestLogForRun(selectedRun.id)}
                   failure={selectedTask.status === "failed" && selectedRun ? readableRunSummary(selectedRun.summary) : undefined}
                   followUp={selectedTaskFinished && selectedRun ? <TaskFollowUp key={`${selectedTask.id}:${selectedRun.id}`} busy={busy} resumesSession={selectedRun.transport === "acp" && Boolean(selectedRun.sessionId)}
                     policy={selectedAutonomy?.data?.effective} policyError={selectedAutonomy?.error}
                     supportsScope={Boolean(providers.find((item) => item.provider === selectedRun.provider)?.editPolicies?.includes("scope"))}
                     roots={(data?.projects.find((item) => item.id === selectedTask.projectId)?.directories ?? []).filter((item) => selectedTask.directoryIds.includes(item.id))} worktree={selectedTask.usesWorktree}
                     primary={selectedTask.status !== "failed"}
                     onSend={(prompt, editPolicy) => void mutate(() => editPolicy ? client.sendTaskMessage(selectedTask.id, prompt, editPolicy) : client.sendTaskMessage(selectedTask.id, prompt), "Nova rodada solicitada.")} /> : undefined}
                    publishing={selectedTask.usesWorktree && selectedTask.branch ? <TaskPublishing key={selectedTask.id} task={selectedTask} actions={selectedActions} busy={busy} pullRequests={selectedPullRequests}
                     suggestionClient={client} onSuggest={(choice) => client.suggestCommit(selectedTask.id, choice)}
                     onRefreshPullRequests={() => void mutate(async () => { const result = await client.refreshPullRequests(selectedTask.id); if (result.warnings[0]) throw new Error(result.warnings[0]); return result; }, "Pull request atualizado.")} locked={!selectedTaskFinished}
                     onRequest={(input) => void mutate(() => client.requestTaskAction(selectedTask.id, { ...input, confirmed: true }), (done) => deliveryNotice(done))}
                     onDeliver={(input) => void deliverAll(selectedTask.id, input)}
                     loadChangedFiles={() => client.getWorktreeCommitFiles?.(selectedTask.id) ?? Promise.reject(new Error("Consulta de arquivos indisponível."))}
                     onDecide={(actionId, decision) => void mutate(() => client.decideTaskAction(actionId, decision), decision === "approve" ? "Ação aprovada; confira o resultado abaixo." : "Ação rejeitada.")}
                     onRemoveWorktree={() => void mutate(() => client.removeTaskWorktrees(selectedTask.id), "Cópia separada removida; a branch foi mantida.")} /> : !selectedTask.usesWorktree && client.getDirectPublishing ? <DirectTaskPublishing key={selectedTask.id} task={selectedTask} actions={selectedActions} client={client} busy={busy} locked={!selectedTaskFinished}
                     onRequest={(input) => void mutate(() => client.requestTaskAction(selectedTask.id, { ...input, confirmed: true }), (done) => deliveryNotice(done))}
                     onDecide={(actionId, decision) => void mutate(() => client.decideTaskAction(actionId, decision), "Decisão registrada; confira o resultado abaixo.")} /> : undefined}
                   actions={<>
                     {selectedTask.status === "queued" && <button className="primary" disabled={busy} onClick={() => open({ kind: "execute", task: selectedTask })}><Play size={16} aria-hidden="true" /> Executar tarefa</button>}
                     {selectedApproval && selectedTask.status === "waiting_approval" && <button className="primary" disabled={busy} onClick={() => open({ kind: "approval", approval: selectedApproval })}><ShieldCheck size={16} aria-hidden="true" /> Revisar aprovação</button>}
                     {selectedTask.status === "failed" && <button className="primary" disabled={busy} onClick={() => tryAgain(selectedTask, selectedRun)}><RefreshCw size={16} aria-hidden="true" /> {busy ? "Aguarde…" : "Tentar de novo"}</button>}
                     {(selectedTask.status === "failed" || selectedTask.status === "completed" || selectedTask.comparisonId) && <MoreMenu>
                       {selectedTask.comparisonId && <a href={`#/comparisons/${encodeURIComponent(selectedTask.comparisonId)}`}><GitCompare size={15} aria-hidden="true" /> Comparar provedores</a>}
                       {selectedTask.status === "failed" && <button type="button" disabled={busy} onClick={() => void mutate(() => client.retryTask(selectedTask.id), "Tarefa de volta na fila.")}><ListTodo size={15} aria-hidden="true" /> Reenfileirar sem executar</button>}
                       {selectedTask.status === "completed" && <button type="button" disabled={busy} onClick={() => open({ kind: "related", task: selectedTask })}><Plus size={15} aria-hidden="true" /> Criar tarefa relacionada</button>}
                     </MoreMenu>}
                   </>}
                 />
               ) : (
                 !error && (checkedTaskRoute === taskRoute
                   ? <div className="empty">Tarefa não encontrada. <a className="text-button" href="#/tasks">Voltar à fila</a></div>
                   : <div className="loading-area page"><LoadingOverlay label="Carregando tarefa…" /></div>)
               )}
               {formError && !dialog && taskRoute !== "new" && <div className="error" role="alert">{formError}</div>}
               </div>
               </div>
             </section>
           ) : active === "not-found" ? <section className="route-not-found"><img className="maestro-mark" src={maestroUrl} alt="" width={72} height={72} /><div className="eyebrow">ROTA LOCAL</div><h1>Página não encontrada</h1><p>Essa rota não faz parte da Control Room.</p><button className="primary" onClick={() => navigate("chat")}>Voltar ao chat</button></section> : <>
          {(active !== "overview" || !data) && <div className={inSettings ? "page-heading settings-heading" : "page-heading"}>
            <div>
              <h1>
                {pageTitle[active as Exclude<PageRoute, "not-found">]?.[0] ?? "Sala de controle"}
              </h1>
              {pageTitle[active]?.[1] && <p>{pageTitle[active][1]}</p>}
            </div>
            <div className="heading-actions">
              <button
                className="secondary"
                onClick={active === "providers" && data ? refreshProviders : () => void refresh()}
                disabled={busy || (active === "providers" && (providersLoading || providerPending !== null))}
              >
                <RefreshCw size={16} className={busy || (active === "providers" && providersLoading) ? "spinning" : ""} />
                {active === "providers" && data ? "Consultar versões" : "Atualizar"}
              </button>
            </div>
          </div>}
          <div className="feedback" aria-live="polite" role="status">
            {notice}
          </div>
          {error && (
            <div className="error" role="alert">
              {error}
            </div>
          )}
          {inCatalog && formError && !dialog && <div className="error" role="alert">{formError}</div>}
          {!data ? (
            error
              ? <div className="empty">O painel está indisponível. Tente atualizar novamente.</div>
              : <div className="loading-area page"><LoadingOverlay label="Carregando sala de controle…" /></div>
          ) : (
            <>
              {active === "overview" ? <HomePage client={client} snapshot={data} inbox={inbox} goalsWaiting={waitingGoals.length} providers={providers} providersLoading={providersLoading} providersError={providersError} newChat={newConversationHash()} />
              : active === "git" ? <GitPage client={client} projects={projects} revision={gitRevision} />
              : active === "orchestration" ? <OrchestrationPage client={client} projects={projects} revision={gitRevision} />
              : active === "goals" ? <GoalsPage client={client} goalId={goalId} projects={projects} providers={providers} providersError={providersError} revision={gitRevision} />
              : active === "automations" ? <AutomationsPage client={client} projects={projects} providers={providers} providersLoading={providersLoading} providersError={providersError} revision={gitRevision} />
              : active === "consumption" ? <ConsumptionPage client={client} revision={gitRevision} providers={providers} providersLoading={providersLoading} providersError={providersError} />
              : inSettings ? <SettingsNavigation current={setting.id}>
              {active === "settings" ? <SettingsPage projects={projects} current={setting.id} client={client} providers={providers} notificationsOn={notificationsOn} theme={theme} onToggleNotifications={() => void toggleNotifications()} onShortcuts={() => setShortcutsOpen(true)}
                diagnostics={setting.id === "diagnostics" || setting.id === "data" ? <HostDiagnostics host={host} detailed section={setting.id} /> : undefined}
                interfacePreference={interfacePreference} onInterfacePreference={setInterfacePreference}
                onToggleTheme={() => setTheme((value) => value === "dark" ? "light" : "dark")}
                startup={startup} onStartup={setStartup} />
              : active === "skills" ? <SkillsPage skills={skills} agents={agentsKnown ? agentProfiles : null} tasks={data.tasks} skillId={routeId(hash, "skills")} busy={busy} catalogActions={catalogActions} onReload={reloadCatalog}
                onCreate={(input) => void mutate(() => client.createSkill(input), "Skill criada.", reloadCatalog)}
                onUpdate={(id, input) => void mutate(() => client.updateSkill(id, input), "Skill salva. O arquivo original, se houver, não foi alterado.", reloadCatalog)}
                onDelete={(skill) => { if (window.confirm(deletionWarning(skill, agentsKnown ? agentProfiles : null, data.tasks))) void mutate(() => client.deleteSkill(skill.id), "Skill excluída.", reloadCatalog); }} />
              : active === "agents" ? <AgentsPage agents={agentProfiles} agentId={routeId(hash, "agents")} skills={skills} providers={providers} busy={busy} catalogActions={catalogActions}
                onCreate={(input) => void mutate(() => client.createAgent(input), "Agente criado. Escolha-o ao criar uma tarefa.", reloadCatalog)}
                onUpdate={(id, input) => void mutate(() => client.updateAgent(id, input), "Agente salvo.", reloadCatalog)}
                onDelete={(agent) => { if (window.confirm(`Excluir o agente "${agent.name}"? As tarefas que já o usaram mantêm o histórico.`)) void mutate(() => client.deleteAgent(agent.id), "Agente excluído.", reloadCatalog); }} />
              : <ProvidersPage pickPath={client.pickPath} providers={providers} loading={providersLoading} error={providersError} pending={providerPending}
                loginRequest={client.antigravityLogin} onLoginConfirmed={onLoginConfirmed}
                onUpdate={client.updateProviderCli ? (provider, version, release) => void updateProviderCli(provider, version, release) : undefined}
                onVerify={(provider) => void changeProvider(provider, () => client.verifyProvider(provider))}
                onChange={(provider, patch) => void changeProvider(provider, () => client.updateProvider(provider, patch))} />}
              </SettingsNavigation> :
              <div className={`dashboard-grid page-${active}`}>
                <div className="primary-column">
                  {active === "inbox" && <Panel id="inbox" title="Decisões pendentes" eyebrow="PRECISA DE VOCÊ" action={<span className="count-badge amber">{waitingCount}</span>}>
                    {pendingPermissions.error && <div className="error" role="alert">{pendingPermissions.error}</div>}
                    <NeedsYouInbox items={inbox} goals={waitingGoals} projectName={projectName} permissions={pendingPermissions.waiting} busy={busy} onPermission={answerPermission} onScope={decideScope} />
                  </Panel>}
                  {active === "projects" &&
                  <Panel
                    id="projects"
                    title="Seus projetos"
                    eyebrow="WORKSPACE"
                    action={
                      <button
                        className="text-button"
                        disabled={busy}
                        onClick={() => open({ kind: "project" })}
                      >
                        <Plus size={15} />
                        Cadastrar projeto
                      </button>
                    }
                  >
                    <ProjectList client={client} projects={projects} tasks={tasks} runs={data.runs} />
                    {!projects.length && (
                      <div className="empty maestro-empty">
                        <img src={maestroUrl} alt="" width={88} height={88} />
                        <strong>A orquestra ainda está afinando</strong>
                        <span>Cadastre seu primeiro projeto local para o Eleazar começar a reger os agentes.</span>
                      </div>
                    )}
                  </Panel>}
                  {active === "tasks" &&
                  <Panel
                    id="queue"
                    title="Fila de tarefas"
                    eyebrow="PRÓXIMOS PASSOS"
                    action={
                      <span className="count-badge">
                        {filteredTasks.length} tarefas
                      </span>
                    }
                  >
                    <div className="queue-toolbar">
                      <label className="search">
                        <Search size={16} />
                        <input
                          aria-label="Buscar tarefa"
                          placeholder="Buscar por título ou ID…"
                          value={query}
                          onChange={(event) => setQuery(event.target.value)}
                        />
                      </label>
                      <Select
                        aria-label="Filtrar por projeto"
                        value={projectFilter}
                        onChange={setProjectFilter}
                        searchable={projects.length > 8}
                        options={[{ value: "all", label: "Todos os projetos" }, ...projects.map((project) => ({ value: project.id, label: project.name }))]}
                      />
                      <div className="view-toggle" role="group" aria-label="Visualização das tarefas">
                        <button type="button" aria-pressed={taskView === "board"} onClick={() => setTaskView("board")}><Kanban size={14} aria-hidden="true" /> Quadro</button>
                        <button type="button" aria-pressed={taskView === "list"} onClick={() => setTaskView("list")}><List size={14} aria-hidden="true" /> Lista</button>
                      </div>
                    </div>
                    {taskView === "board" && filteredTasks.length > 0 && (
                      <TaskBoard cards={filteredTasks.map(placed)} busy={busy} location={(task) => task.branch ?? directoryName(task)}
                        onOpen={openTask} onExecute={(task) => { openTask(task.id); open({ kind: "execute", task }); }} />
                    )}
                    {taskView === "list" && <div className="table-wrap">
                      <table>
                        <thead>
                          <tr>
                            <th>Tarefa</th>
                            <th>Projeto</th>
                            <th>Pasta</th>
                            <th>Prioridade</th>
                            <th>Status</th>
                            <th>
                              <span className="sr-only">Ações</span>
                            </th>
                          </tr>
                        </thead>
                        <tbody>
                          {filteredTasks.map((task) => (
                            <tr key={task.id}>
                              <td>
                                <span className="task-id">{task.id}</span>
                                <button
                                  className="task-title"
                                   onClick={() => openTask(task.id)}
                                >
                                  {task.title}
                                </button>
                              </td>
                              <td className="project-cell">
                                {projectName(task.projectId)}
                              </td>
                              <td>{directoryName(task)}</td>
                              <td>
                                <span className={`priority ${task.priority}`}>
                                  <span className="dot" />
                                  {priorities[task.priority]}
                                </span>
                              </td>
                              <td>
                                <span className={`status ${task.status}`}>
                                  {task.status === "running" && (
                                    <Activity size={12} />
                                  )}
                                  {statuses[task.status]}
                                </span>
                              </td>
                              <td>
                                {task.status === "queued" ? (
                                   <button className="text-button" aria-label={`Executar ${task.title}`} disabled={busy} onClick={() => { openTask(task.id); open({ kind: "execute", task }); }}>
                                    <Play size={14} /> Executar
                                  </button>
                                ) : task.status === "failed" ? (
                                   <button className="text-button danger" aria-label={`Ver erro de ${task.title}`} onClick={() => openTask(task.id)}>
                                    Ver erro
                                  </button>
                                ) : task.status === "completed" ? (
                                  <button className="text-button" aria-label={`Ver resultado de ${task.title}`} onClick={() => openTask(task.id)}>
                                    Ver resultado
                                  </button>
                                ) : (
                                   <button className="icon-button" aria-label={`Ver ${task.title}`} onClick={() => openTask(task.id)}>
                                    <ChevronRight size={17} />
                                  </button>
                                )}
                              </td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>}
                    {!filteredTasks.length && (
                      <div className="empty">
                        {tasks.length
                          ? "Nenhuma tarefa corresponde aos filtros."
                          : "Sua fila está vazia. Crie uma nova tarefa."}
                      </div>
                    )}
                    <div className="panel-footer">
                      <span>{taskView === "board" ? "Colunas definidas pelo estado da tarefa, da rodada e das entregas" : "Ordenadas por prioridade e data de criação"}</span>
                      <span>
                        <Clock3 size={13} /> Estado atual
                      </span>
                    </div>
                  </Panel>}
                  {(active === "executions" || active === "logs") && <nav className="history-tabs view-toggle" aria-label="Histórico">
                    <a href="#/executions" aria-current={active === "executions" ? "page" : undefined}>Rodadas</a>
                    <a href="#/logs" aria-current={active === "logs" ? "page" : undefined}>Registros</a>
                  </nav>}
                  {active === "executions" &&
                  <Panel
                    id="runs"
                     title="Histórico de rodadas"
                    action={
                      <span className="live-label">
                        <span className="dot green" />
                        Estado persistido
                      </span>
                    }
                  >
                    <RunHistory client={client} runs={data.runs} tasks={tasks} projectName={projectName} latestLog={latestLogForRun} onOpen={openExecution} />
                  </Panel>}
                  {active === "logs" &&
                  <Panel
                    id="logs"
                    title="Atividade recente"
                    eyebrow="LOGS DO WORKSPACE"
                    action={
                      <Select
                        aria-label="Filtrar nível dos logs"
                        size="compact"
                        value={logLevel}
                        onChange={setLogLevel}
                        options={[{ value: "all", label: "Todos os níveis" }, { value: "info", label: "Informação" }, { value: "warn", label: "Aviso" }, { value: "error", label: "Erro" }]}
                      />
                    }
                  >
                    <div className="log-list">
                      {data.logs
                        .filter(
                          (log) => logLevel === "all" || log.level === logLevel,
                        )
                        .slice(0, logLimit)
                        .map((log) => (
                          <div key={log.id} className="log-row">
                            <time dateTime={log.createdAt}>
                              {new Date(log.createdAt).toLocaleTimeString("pt-BR")}
                            </time>
                            <span className={`log-level ${log.level}`}>
                              {log.level === "info"
                                ? "INFO"
                                : log.level === "warn"
                                  ? "AVISO"
                                  : "ERRO"}
                            </span>
                            <span>{log.message}</span>
                          </div>
                        ))}
                      {!data.logs.some(
                        (log) => logLevel === "all" || log.level === logLevel,
                      ) && <div className="empty">Nenhum log neste nível.</div>}
                    </div>
                    {data.logs.filter((log) => logLevel === "all" || log.level === logLevel).length > logLimit && <div className="panel-footer">
                      <span>{logLimit} registros exibidos</span>
                      <button className="secondary" onClick={() => setLogLimit((value) => value + logPageSize)}>Mostrar mais</button>
                    </div>}
                  </Panel>}
                </div>
              </div>}
              <footer className="page-footer">
                <span>ELEAZAR CONTROL ROOM</span>
                <span>Local first · Interface v0.1</span>
              </footer>
            </>
          )}
          </>}
        </main>}
      </div>
      {shortcutsOpen && (
        <Modal title="Atalhos de teclado" onClose={() => setShortcutsOpen(false)}>
          <p className="form-intro">Os atalhos de uma tecla não agem enquanto você digita em um campo.</p>
          <dl className="shortcut-list">
            {shortcutList.map((item) => (
              <div key={item.label}>
                <dt>{item.keys.map((key, index) => <span key={key}>{index > 0 && <span className="shortcut-then">{item.keys[0] === "G" ? " depois " : " + "}</span>}<kbd>{key}</kbd></span>)}</dt>
                <dd>{item.label}</dd>
              </div>
            ))}
          </dl>
          <div className="form-actions"><button type="button" className="primary" onClick={() => setShortcutsOpen(false)}>Entendi</button></div>
        </Modal>
      )}
      {dialog && (
        <Modal
          title={
            dialog.kind === "project"
              ? "Cadastrar projeto local"
              : dialog.kind === "edit-project"
              ? "Editar projeto"
              : dialog.kind === "catalog-import"
              ? "Importar skills e agentes"
              : dialog.kind === "catalog-undo"
              ? "Desfazer última importação"
               : dialog.kind === "execute"
                 ? "Executar tarefa"
                 : dialog.kind === "related"
                   ? "Criar tarefa relacionada"
                   : "Revisar aprovação"
          }
          onClose={() => { setDialog(null); if (dialog.kind === "catalog-import" || dialog.kind === "catalog-undo") setFormError(""); }}
          busy={busy}
        >
          {busy && <LoadingOverlay label="Aguarde…" />}
          {formError && (
            <div className="error" role="alert">
              {formError}
            </div>
          )}
          {dialog.kind === "catalog-import" && (
            <CatalogImportDialog client={client} skills={skills} agents={agentsKnown ? agentProfiles : null} busy={busy} failed={Boolean(formError)}
              onCancel={() => { setDialog(null); setFormError(""); }} onReview={() => { setFormError(""); reloadCatalog(); }}
              onImport={(source, conflicts, review) => void mutate(() => review ? client.importCatalog(source, conflicts, review) : client.importCatalog(source, conflicts), (result) => importSummary(result), reloadCatalog)} />
          )}
          {dialog.kind === "catalog-undo" && (
            <CatalogUndoDialog client={client} busy={busy} failed={Boolean(formError)} onCancel={() => { setDialog(null); setFormError(""); }} onReview={() => setFormError("")}
              onUndo={(revision) => void mutate(() => client.undoCatalogImport(revision), ({ skills: undone, agents }) =>
                `Importação desfeita. Skills: ${undone.restored} restaurada(s), ${undone.removed} removida(s); agentes: ${agents.restored} restaurado(s), ${agents.removed} removido(s).`, reloadCatalog)} />
          )}
          {(dialog.kind === "project" || dialog.kind === "edit-project") && (
            <form onSubmit={submitProject}>
              <p className="form-intro">
                {interfacePreference?.mode === "guided"
                  ? (dialog.kind === "edit-project" ? "Você pode mudar o nome e as pastas do projeto. Para trocar o caminho de uma pasta cadastrada, adicione a nova pasta." : "Dê um nome ao projeto e informe o caminho completo da pasta no seu computador. Cadastrar não publica nada no GitHub.")
                  : (dialog.kind === "edit-project"
                    ? "Renomeie o projeto e os diretórios, mude a ordem, adicione pastas ou remova as que nenhuma tarefa usa. O caminho de um diretório já cadastrado não muda."
                    : "Informe um ou mais diretórios do projeto. O núcleo local valida e persiste o cadastro antes de a interface ser atualizada.")}
              </p>
              <p className="form-intro">Se a pasta não usa Git, as tarefas editam os arquivos originais. Faça uma cópia antes se precisar voltar atrás.</p>
              <label>
                Nome do projeto
                <input
                  name="name"
                  required
                  maxLength={100}
                  defaultValue={dialog.kind === "edit-project" ? dialog.project.name : undefined}
                  placeholder="Meu projeto"
                />
              </label>
              <fieldset className="directory-fields">
                <legend>{interfacePreference?.mode === "guided" ? "Pastas no computador" : "Diretórios locais"}</legend>
                {projectDirectories.map((directory, index) => (
                  <div className="directory-field" key={index}>
                    <label>
                      {interfacePreference?.mode === "guided" ? "Nome curto da pasta" : "Rótulo do diretório"}
                      <input
                        value={directory.name}
                        maxLength={100}
                        placeholder={`Diretório ${index + 1}`}
                        onChange={(event) => setProjectDirectories((current) => current.map((item, itemIndex) => itemIndex === index ? { ...item, name: event.target.value } : item))}
                      />
                    </label>
                    <PathPicker pickPath={client.pickPath} mode="folder" label={interfacePreference?.mode === "guided" ? "Caminho completo da pasta" : "Caminho local absoluto"}
                        required
                        value={directory.path}
                        readOnly={Boolean(directory.id)}
                        title={directory.id ? "O caminho de um diretório cadastrado não muda" : undefined}
                        maxLength={500}
                        placeholder="C:\Projetos\meu-projeto"
                        onChange={(path) => setProjectDirectories((current) => current.map((item, itemIndex) => itemIndex === index ? { ...item, path } : item))}
                      />
                    <div className="directory-actions" aria-label={`Ações para diretório ${index + 1}`}>
                      <button type="button" className="secondary" disabled={busy || index === 0} onClick={() => setProjectDirectories((current) => current.map((item, itemIndex) => itemIndex === index - 1 ? current[index]! : itemIndex === index ? current[index - 1]! : item))}>Subir</button>
                      <button type="button" className="secondary" disabled={busy || index === projectDirectories.length - 1} onClick={() => setProjectDirectories((current) => current.map((item, itemIndex) => itemIndex === index + 1 ? current[index]! : itemIndex === index ? current[index + 1]! : item))}>Descer</button>
                      <button type="button" className="secondary danger" disabled={busy || projectDirectories.length === 1} onClick={() => setProjectDirectories((current) => current.filter((_, itemIndex) => itemIndex !== index))}>Remover</button>
                    </div>
                  </div>
                ))}
                <button type="button" className="text-button" disabled={busy} onClick={() => setProjectDirectories((current) => [...current, { name: "", path: "" }])}><Plus size={15} /> Adicionar diretório</button>
                <small>Os caminhos devem existir, ser absolutos e não podem se repetir.</small>
              </fieldset>
              <p className="form-intro">Onde o agente trabalha é automático: pastas com Git ganham uma cópia separada por tarefa, e pastas comuns são alteradas na própria pasta. Dá para mudar depois, na página do projeto.</p>
              <div className="form-actions">
                <button
                  type="button"
                  className="secondary"
                  onClick={() => setDialog(null)}
                  disabled={busy}
                >
                  Cancelar
                </button>
                <button className="primary" disabled={busy}>
                  {dialog.kind === "edit-project" ? (busy ? "Salvando…" : "Salvar alterações") : busy ? "Cadastrando…" : "Cadastrar projeto"}
                </button>
              </div>
            </form>
          )}
          {dialog.kind === "related" && (
            <form onSubmit={(event) => submitRelatedTask(event, dialog.task)}>
              <p className="form-intro">Esta tarefa herdará projeto, diretório, escopo, prioridade e tipo de <strong>{dialog.task.title}</strong>.</p>
              <label>
                Título
                <input name="title" required maxLength={160} placeholder="Próximo passo relacionado" autoFocus />
              </label>
              <label>
                Prompt
                <textarea name="prompt" required maxLength={20000} rows={6} placeholder="Descreva o trabalho que deve continuar neste mesmo contexto…" />
              </label>
              <div className="form-actions">
                <button type="button" className="secondary" disabled={busy} onClick={() => setDialog(null)}>Cancelar</button>
                <button className="primary" disabled={busy}>{busy ? "Criando…" : "Criar tarefa"}</button>
              </div>
            </form>
          )}
          {dialog.kind === "execute" && (
            <div className="task-detail">
              <span className="task-id">{dialog.task.id} · {projectName(dialog.task.projectId)}</span>
              <h3>{dialog.task.title}</h3>
              <p className="form-intro">
                A rodada começa assim que houver vaga. O resultado fica no histórico da tarefa.
              </p>
              {providersError && <div className="error" role="alert">Não foi possível consultar os provedores: {providersError}</div>}
              <ExecutionLaunchFields launch={launch} busy={busy} roots={(data?.projects.find((item) => item.id === dialog.task.projectId)?.directories ?? []).filter((item) => dialog.task.directoryIds.includes(item.id))} worktree={dialog.task.usesWorktree} />
              <div className="form-actions">
                <button type="button" className="secondary" disabled={busy} onClick={() => setDialog(null)}>Cancelar</button>
                <button className="primary" disabled={busy || Boolean(launch.conflict)} onClick={() => void mutate(() => {
                  const options = launch.options();
                  return untilPreparing(dialog.task.id, Object.keys(options).length ? client.executeTask(dialog.task.id, launch.provider || undefined, options) : client.executeTask(dialog.task.id, launch.provider || undefined));
                }, "Execução solicitada. Acompanhe o andamento da tarefa.")}>
                  <Play size={16} /> {busy ? "Iniciando…" : "Executar agora"}
                </button>
              </div>
            </div>
          )}
          {dialog.kind === "approval" && (
            <div className="approval-detail">
              <span className="approval-label">
                {dialog.approval.id} · {dialog.approval.taskId}
              </span>
              <h3>{dialog.approval.title}</h3>
              <p>{dialog.approval.description}</p>
              <div className="approval-action">
                <GitBranch size={16} />
                {dialog.approval.action}
              </div>
              <p className="form-intro">
                Aprovar devolve a tarefa à fila. Rejeitar a cancela.
                A decisão é gravada pelo núcleo local antes da atualização.
              </p>
              <div className="form-actions">
                <button
                  className="secondary danger"
                  disabled={busy}
                  onClick={() =>
                    void mutate(
                      () => client.decideApproval(dialog.approval.id, "reject"),
                      "Proposta rejeitada. A tarefa foi cancelada.",
                    )
                  }
                >
                  <X size={16} />
                  Rejeitar
                </button>
                <button
                  className="primary"
                  disabled={busy}
                  onClick={() =>
                    void mutate(
                      () =>
                        client.decideApproval(dialog.approval.id, "approve"),
                      "Proposta aprovada. A tarefa voltou à fila.",
                    )
                  }
                >
                  <Check size={16} />
                  {busy ? "Registrando…" : "Aprovar proposta"}
                </button>
              </div>
            </div>
          )}
        </Modal>
      )}
    </div>
  );
}
