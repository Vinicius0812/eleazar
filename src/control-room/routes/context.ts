import type { IncomingMessage, ServerResponse } from "node:http";

import type { ControlRoomService } from "../../core/control-room-service.js";
import type { ConversationService } from "../../core/conversation-service.js";
import type { CoordinationService } from "../../core/coordination-service.js";
import type { OutboundActionService } from "../../core/outbound-actions.js";
import type { PullRequestService } from "../../core/pull-requests.js";
import type { AutomationService } from "../automations.js";
import type { CommitSuggestionService } from "../commit-suggestion.js";
import type { TaskFileExplorer } from "../file-explorer.js";
import type { GoalExecution } from "../goal-execution.js";
import type { LocalGoalPlanService } from "../goal-plans.js";
import type { LocalGoalService } from "../goals.js";
import type { HostMaintenance } from "../host-maintenance.js";
import type { ProjectAreas } from "../project-areas.js";
import type { ProjectGit } from "../project-git.js";
import type { ProjectTerminals } from "../project-terminal.js";
import type { ProviderStatusService } from "../provider-status.js";
import type { ControlRoomTaskExecutor } from "../task-executor.js";

/** What a host offers through the local API. The routes of an absent service answer that it is not configured. */
export interface ControlRoomApiServices {
  service: ControlRoomService;
  executor?: ControlRoomTaskExecutor | undefined;
  providers?: ProviderStatusService | undefined;
  actions?: OutboundActionService | undefined;
  pullRequests?: PullRequestService | undefined;
  /** Defaults to an explorer over `service`. */
  explorer?: TaskFileExplorer | undefined;
  terminals?: ProjectTerminals | undefined;
  suggestions?: CommitSuggestionService | undefined;
  conversations?: ConversationService | undefined;
  /** Defaults to a host without backup or restart. */
  host?: HostMaintenance | undefined;
  coordinations?: CoordinationService | undefined;
  automations?: AutomationService | undefined;
  goals?: LocalGoalService | undefined;
  goalPlans?: LocalGoalPlanService | undefined;
  goalExecution?: Pick<GoalExecution, "controls" | "events" | "compatibility" | "approvals" | "actions" | "quotaResume"> & Partial<Pick<GoalExecution, "delivery">> | undefined;
}

/** One request, with the services its route may need. */
export interface RouteContext extends Omit<ControlRoomApiServices, "explorer" | "host"> {
  explorer: TaskFileExplorer;
  areas: ProjectAreas;
  projectGit: ProjectGit;
  request: IncomingMessage;
  response: ServerResponse;
  method: string;
  url: URL;
}

/** Answers the request and returns true, or returns false, without side effects, when the address belongs to another domain. */
export type RouteHandler = (context: RouteContext) => boolean | Promise<boolean>;
