/** Stable provider id. Which ids exist is decided by the descriptors registered in the host. */
export type ProviderName = string;
/** Applies only to the current turn and never grants persistent provider permissions. */
export type EditPolicy = "scope" | "review";
export interface ScopedEditDecision { decision: "approve" | "deny" | "manual"; reason: string; locations: string[]; }

/** Shape of a provider id; `auto` is reserved for the router. */
export function isProviderName(value: string): value is ProviderName {
  return /^[a-z][a-z0-9-]{0,31}$/.test(value) && value !== "auto";
}

export const taskKinds = [
  "implementation",
  "review",
  "planning",
  "research",
  "testing",
  "documentation",
  "unknown"
] as const;

export type TaskKind = (typeof taskKinds)[number];

export const claudeTextTaskKinds: ReadonlySet<TaskKind> = new Set(["review", "planning"]);

export interface TokenUsage {
  input?: number;
  output?: number;
  thinking?: number;
  cacheRead?: number;
  /** Input written to the cache. Only the consumption record uses it; the usage history keeps its own fields. */
  cacheWrite?: number;
  total?: number;
}

/** Everything the core needs to know about a provider; how it is launched stays in the adapters. */
export interface ProviderDescriptor {
  supportsAutonomy?: true;
  editPolicies?: readonly EditPolicy[];
  /** This adapter implements the Area pilot's restricted per-file tool policy. */
  areaExecution?: true;
  /** The adapter enforces a session with no tools, including reads. */
  supportsToolDenial?: true;
  /**
   * How the adapter runs a `restricted` turn. `read_tools`: Eleazar leaves only the read tools. `agent_mode`: the
   * agent's own mode, which must be announced and confirmed by the session. Absent: it refuses restricted turns.
   */
  restrictedExecution?: { kind: "read_tools" } | { kind: "agent_mode"; mode: string };
  /** The adapter can start a restricted turn without the agent's optional features, for a smaller context. */
  leanExecution?: true;
  /** Place in the group chat. Absent: there is no reviewed text-only session for it. */
  groupChat?: "checked_on_open" | { unavailable: string };
  id: ProviderName;
  label: string;
  transport: "acp" | "legacy";
  roles: { implementer: boolean; reviewer: boolean };
  /** Router weight for each task kind; kinds left out use `unknown`. */
  affinity: Readonly<Partial<Record<TaskKind, number>>>;
  /** Whether the provider takes part in Automatico until the operator says otherwise. */
  automaticByDefault: boolean;
  /** Official command the operator runs in their own terminal. Eleazar never runs it. */
  loginCommand: string;
  loginHint: string;
  /** File names accepted when the operator overrides the executable path. */
  executableNames: readonly string[];
}

/** What the core checks before handing an Area to a provider. */
export type AreaCapability = Pick<ProviderDescriptor, "id" | "areaExecution" | "transport">;

/**
 * Only a provider that declares the restricted per-file policy and runs over ACP, where the host answers every
 * permission, may work in an Area. An unknown provider never can.
 */
export function supportsAreaExecution(descriptor: Pick<AreaCapability, "areaExecution" | "transport"> | null | undefined): boolean {
  return descriptor?.areaExecution === true && descriptor.transport === "acp";
}

/** Operator choices for one provider. They never hold credentials. */
export interface ProviderPreferences {
  enabled: boolean;
  automatic: boolean;
  executablePath: string | null;
  defaultModel: string | null;
  /** Tokens per day the operator allows the Automatico mode to spend on this provider; absent means no limit. */
  dailyTokenBudget?: number | null;
}

/**
 * How much of a provider's allowance is spent: the account's own limit when the provider reports it,
 * otherwise the tokens the Eleazar saw today against the operator's daily budget.
 */
export interface ProviderQuotaSignal {
  usedPercent: number;
  source: "account" | "budget";
  /** A local budget refuses new calls, whatever the percentage above. */
  blocked?: true;
  /** When the limit above renews (ISO). Null or absent when it is unknown. */
  resetAt?: string | null;
  /**
   * The account was exhausted and the renewal time passed, but no new reading confirmed the balance. Automatico waits
   * for it; an explicit choice may still try.
   */
  unconfirmed?: true;
  /** Windows of the account still in force, when the provider reports them. */
  windows?: import("./automations.js").QuotaWindow[];
}
export type ProviderQuotaReader = (provider: ProviderName) => ProviderQuotaSignal | null;
/** Brings old account readings up to date before a choice. It never sends a prompt. */
export type ProviderQuotaRefresh = (providers: readonly ProviderName[]) => Promise<void>;

export interface AgentHealth {
  provider: ProviderName;
  available: boolean;
  authenticated: boolean | null;
  version?: string;
  detail: string;
  executablePath?: string;
  executableSource?: string;
}

export type InstallationMethod = "npm" | "native" | "winget" | "scoop" | "homebrew" | "desktop" | "bundled" | "other";

/** One copy of a provider's CLI found on this computer. */
export interface ProviderInstallation {
  /** Command as the terminal finds it, such as the launcher created by npm. */
  path: string;
  method: InstallationMethod;
  version: string | null;
  /** Whether this is the copy the Eleazar runs. */
  active: boolean;
}

/** What an opened session announced about the advanced execution settings, for its default model. */
export interface AnnouncedExecution {
  /** Whether the agent's restricted mode is listed; null when the adapter does not use one. */
  restrictedMode: boolean | null;
  /** Null when the session has no reasoning selector. */
  thoughtLevel: { options: Array<{ id: string; name: string }>; current: string } | null;
}

/** Result of opening and closing one agent session. No prompt is ever sent. */
export interface AgentVerification {
  /** Absent when no session was opened. */
  execution?: AnnouncedExecution;
  provider: ProviderName;
  /** Whether the agent answered over its protocol. */
  connected: boolean;
  authenticated: boolean | null;
  detail: string;
  models: Array<{ id: string; name: string }>;
  defaultModel: string | null;
  checkedAt: string;
}

export interface AgentRunRequest {
  autonomy?: import("./autonomy.js").EffectiveAutonomy;
  /** Final host check after asynchronous routing, before handing the turn to an adapter, and again after waiting for a slot. */
  assertCurrentPolicy?(): void;
  /** Called by the orchestrator once routing is over, immediately before the chosen adapter receives the turn. */
  onDispatch?(provider: ProviderName): void;
  /** Binary context explicitly supplied for this run, never inferred from local paths. */
  images?: readonly import("./conversation-attachments.js").AgentImage[];
  editPolicy?: EditPolicy;
  /** Host guard for the original Area and the exact execution root; never provided by the API caller. */
  assertAreaScope?(): void;
  /**
   * Extra host check of one verified Edit/Write in an Area turn; a returned text is the reason to refuse it.
   * "check" comes before any question to the operator, "approve" immediately before the permission is granted.
   */
  guardWrite?(write: { toolCallId: string; path: string }, stage: "check" | "approve"): string | null;
  /** The same for one verified Read in an Area turn. It can only refuse. */
  guardRead?(path: string): string | null;
  /** Provisioned by the host store, never accepted from a client execution payload. */
  managedWorktreeRoots?: readonly string[];
  /**
   * Text-only helpers (`deny`) and the read-only chat (`read`: Read, Glob, Grep) must fail closed when
   * a provider cannot restrict its tools. Neither ever grants a permission.
   */
  tools?: "deny" | "read";
  /**
   * Runs the turn under the tightest policy the adapter knows (read-only tools, or the agent's own restricted mode)
   * and refuses every permission. An agent mode is not proof that the agent has no tools: never use it as `tools`.
   */
  restricted?: true;
  /**
   * Asks for a smaller context, without the agent's optional features. Only with `restricted` and a new session. It is a
   * request, not a protection: the agent does not confirm what it left out.
   */
  lean?: true;
  /** Reasoning level announced by the session. An unknown one fails before the prompt, unless marked optional. */
  thoughtLevel?: string;
  /** Keeps the agent's own level when the session does not announce `thoughtLevel`. */
  thoughtLevelOptional?: true;
  prompt: string;
  systemPrompt?: string;
  cwd: string;
  model?: string;
  /** Optional policy for the model announced by the actual execution session. */
  acceptModel?(model: { id: string; name: string }): boolean;
  sessionId?: string;
  additionalDirectories?: string[];
  taskKind?: TaskKind;
  signal?: AbortSignal;
  /** Hard limit for the whole turn. */
  timeoutMs?: number;
  /** The wait for a slot of the host also spends `timeoutMs`, for turns that end at a fixed time. */
  timeoutIncludesWait?: true;
  /** Tells when the turn starts and stops waiting for a slot of the host. Nothing was sent meanwhile. */
  onSlotWait?: (waiting: boolean) => void;
  /** Ends the turn when the agent sends nothing for this long; time spent waiting for the operator does not count. */
  idleTimeoutMs?: number;
  onUpdate?: (update: AgentUpdate) => void;
  /** Called when the agent process did not confirm its end in time; `ended` settles when it finally exits. */
  onProcessUnended?: (ended: Promise<void>) => void;
  /** Never receives the content of a write, so it may be recorded. */
  onPermission?: (request: AgentPermissionRequest) => Promise<string | null> | string | null;
  /**
   * Opt-in: replaces `onPermission` for a write under `autonomy` whose content the adapter can show. Only for a host that
   * decides in memory. Without it the content is not even read.
   */
  onWriteReview?: (request: AgentWriteReviewRequest) => Promise<string | null> | string | null;
}

/** Provider-neutral events for an interactive execution. */
export interface AgentUpdate {
  sessionId: string;
  kind: string;
  payload: Record<string, unknown>;
}

/** Exact content of one Edit/Write waiting for a decision. It may be private: show it, never record it. */
export interface AgentProposedChange {
  /** Of the tool, the path, the content and the current state of the file. */
  digest: string;
  /** Text to be replaced. Null when the whole file is written. */
  before: string | null;
  after: string;
  replaceAll: boolean;
}

export interface AgentPermissionRequest {
  sessionId: string;
  toolCallId: string;
  title: string;
  toolKind?: string;
  toolName?: string;
  locations?: string[];
  requiresElevation?: boolean;
  options: Array<{ id: string; name: string; kind: string }>;
}

/** Only for `onWriteReview`. */
export interface AgentWriteReviewRequest extends AgentPermissionRequest { change: AgentProposedChange }

export interface AgentRunResult {
  provider: ProviderName;
  status: "success" | "error";
  response: string;
  durationMs: number;
  sessionId?: string;
  usage?: TokenUsage;
  error?: string;
  /**
   * Only in an error: proof that the prompt was never sent and that the agent process ended. Absent means unknown, and
   * an unknown turn is never repeated.
   */
  notStarted?: true;
  /** The same proof for a turn interrupted by the host, which `notStarted` leaves out so that nobody takes it as a refusal. */
  unprompted?: true;
  /** Problems that did not change the outcome, such as an agent process that did not end in time. */
  warnings?: string[];
}

export interface AgentAdapter {
  readonly provider: ProviderName;
  readonly supportedTasks: ReadonlySet<TaskKind>;
  health(): Promise<AgentHealth>;
  run(request: AgentRunRequest): Promise<AgentRunResult>;
  /** Opens a session without a prompt to confirm connection and login. */
  verify?(force?: boolean): Promise<AgentVerification>;
  /** Last verification still valid for the current executable. */
  lastVerification?(): AgentVerification | null;
  /** Models and settings announced for a folder. Only agents with selectable sessions implement it. */
  catalog?(cwd: string, tools?: "deny"): Promise<ProviderCatalog>;
}

export interface ProviderCatalog {
  runtime: { path: string; version: string; source: string };
  protocolVersion: number;
  settings: Array<{ id: string; name: string; category: string | null; type: "select" | "boolean";
    currentValue: string | boolean; options: Array<{ id: string; name: string }> }>;
  models: Array<{ id: string; name: string }>;
  defaultModel: string | null;
  capabilities?: { loadSession?: boolean; promptImage?: boolean };
  execution?: AnnouncedExecution;
}

/** Stable provider-neutral catalog returned by the local Control Room API. */
export interface ProviderConfig extends ProviderCatalog {
  provider?: ProviderName;
  directoryId: string;
}

export interface RouteRequest {
  requireAreaExecution?: boolean;
  requireAutonomy?: boolean;
  requireToolDenial?: boolean;
  /** Only providers that declare a restricted policy. */
  requireRestricted?: boolean;
  prompt: string;
  preferredProvider?: ProviderName;
  taskKind?: TaskKind;
}

export interface RouteCandidate {
  provider: ProviderName;
  score: number;
  reasons: string[];
  health: AgentHealth;
  /** Could run this request now: installed, signed in, able to do the task and with quota left. */
  eligible?: boolean;
}

export interface RouteDecision {
  taskKind: TaskKind;
  selected: ProviderName | null;
  candidates: RouteCandidate[];
}
