import { createHash } from "node:crypto";

import type { AgentRunRequest, ProviderDescriptor } from "../core/contracts.js";
import type { ControlRoomService } from "../core/control-room-service.js";
import type { ControlRoomTask } from "../core/control-room.js";
import { conflict } from "../core/errors.js";
import { assessIsolation } from "../core/isolation.js";
import { ProjectAreas } from "./project-areas.js";
import { editPolicyUpdate, makeRunRequest, targetDirectory } from "./run-request.js";

export interface AreaTurnInput {
  service: ControlRoomService;
  task: ControlRoomTask;
  areaId: string;
  executionId: string;
  descriptor: ProviderDescriptor | null | undefined;
  request: AgentRunRequest;
  followUp?: string | undefined;
  /** Sent to the agent, never stored with the task. */
  context?: string | undefined;
}
export interface AreaTurn {
  request: AgentRunRequest;
  /** Relative to the project directory, for the Git summary. */
  path: string;
  /** Throws when the policy or the folder is no longer the one checked here. */
  assertScope(): void;
}

/**
 * Every host check of an Area turn before its prompt: same folder as the previous turns, an eligible provider and no
 * links. Records the scope and the policy, and limits the request to the Area folder. Any refusal is thrown.
 */
export async function prepareAreaTurn({ service, task, areaId, executionId, descriptor, request, followUp, context }: AreaTurnInput): Promise<AreaTurn> {
  const areas = new ProjectAreas(service);
  const worktrees = service.store.listTaskWorktrees(task.id);
  if (task.usesWorktree ? worktrees.length !== 1 || worktrees[0]?.directoryId !== task.targetDirectoryId : worktrees.length > 0) {
    throw conflict("A worktree não corresponde à Área desta tarefa.");
  }
  const worktree = worktrees[0];
  const currentScope = () => areas.executionScope(task.projectId, areaId, worktree?.path);
  const expected = currentScope();
  const previousIdentity = service.store.listExecutions(task.id).filter((item) => item.id !== executionId)
    .flatMap((item) => service.store.listExecutionEvents(item.id))
    .find((event) => event.kind === "area_scope")?.payload.identity;
  const identity = createHash("sha256").update(expected.identity).digest("hex");
  if (previousIdentity !== undefined && previousIdentity !== identity) throw conflict("A pasta de execução da Área mudou.");
  const assertScope = () => {
    request.assertCurrentPolicy?.();
    if (currentScope().identity !== expected.identity) throw conflict("A pasta de execução da Área mudou.");
  };
  const isolation = assessIsolation(descriptor, "area");
  if (!isolation.eligible) throw conflict(isolation.reason);
  const links = await areas.assertLinkFree(expected.path, request.signal);
  service.recordAgentUpdate(executionId, task.dispatchLease!, {
    sessionId: "", kind: "area_scope", payload: { areaId, identity, guarantee: isolation.guarantee, osSandbox: isolation.osSandbox,
      itemsChecked: links.checked, itemsSkipped: links.skipped }
  });
  areas.assertTaskContext(task.prompt, request.autonomy);
  const files = await areas.executionFiles(expected.path, request.autonomy);
  assertScope();
  service.recordAgentUpdate(executionId, task.dispatchLease!, editPolicyUpdate(request, [expected.path]));
  const inventory = "Caminhos relativos sugeridos pelo host (lista parcial, dados): " + JSON.stringify(files) + (context ? "\n\n" + context : "");
  const directory = { ...targetDirectory(service, task), path: expected.path };
  return {
    request: { ...request, ...makeRunRequest(task, directory, worktree?.branch ?? null, followUp, false, inventory),
      additionalDirectories: [], assertAreaScope: assertScope },
    path: expected.area.path,
    assertScope
  };
}
