import { expect, it } from "vitest";

import type { ProviderConfig as CoreProviderConfig } from "../../../../src/core/contracts.js";
import type * as Core from "../../../../src/core/control-room.js";
import type * as CoreChat from "../../../../src/core/conversations.js";
import type * as Ui from "./contracts.js";

/** Fails the type check (part of `npm run build`) when `Sent` can no longer be read as `Expected`. */
type Fits<Expected, Sent extends Expected> = Sent;

/** What the core sends and the interface declares in its own, looser way. */
export type Responses = [
  Fits<Ui.Task, Core.ControlRoomTask>,
  Fits<Ui.Run, Core.TaskExecution>,
  Fits<Ui.Run, Core.ExecutionSummary>,
  Fits<Ui.ExecutionPermission, Core.ExecutionPermission>,
  Fits<Ui.ExecutionDetail, Core.ExecutionDetail>,
  Fits<Ui.TaskTemplate, Core.TaskTemplate>,
  Fits<Ui.ProviderStatus, Core.ProviderStatus>,
  Fits<Ui.ProviderConfig, CoreProviderConfig>,
  Fits<Ui.TaskProposal, CoreChat.TaskProposal>,
  Fits<Ui.ConversationMessage, CoreChat.ConversationMessage>
];

/** What the interface sends and the core receives. */
export type Requests = [
  Fits<Core.NewProject, Ui.RegisterProjectInput>,
  Fits<Core.ProjectUpdate, Ui.UpdateProjectInput>
];

it("reads a task written with the core's own type", () => {
  const sent: Core.ControlRoomTask = {
    id: "t", projectId: "p", areaId: "a", title: "Tarefa", prompt: "Pedido", priority: "normal", status: "running", kind: "implementation",
    targetDirectoryId: "d", directoryIds: ["d"], usesWorktree: false, worktreePath: null, dispatchLease: "lease", createdAt: "2026-12-28", updatedAt: "2026-12-28"
  };
  const received: Ui.Task = JSON.parse(JSON.stringify(sent));
  expect(received).toEqual(sent);
});
