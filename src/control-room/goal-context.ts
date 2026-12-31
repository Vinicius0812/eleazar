import { createHash } from "node:crypto";
import { lstatSync,realpathSync } from "node:fs";
import { dirname, resolve, sep } from "node:path";

import { areaPathDecision } from "../core/autonomy-rules.js";
import type { ProviderName } from "../core/contracts.js";
import type { ControlRoomService } from "../core/control-room-service.js";
import type { LocalProject } from "../core/control-room.js";
import { statusError } from "../core/errors.js";
import type { GoalPlanContext, GoalPlanIssue, GoalStep, GoalWriteTarget } from "../core/goal-plan-types.js";
import { goalPlanAutonomy } from "../core/goal-policy.js";
import type { GoalDefinition, GoalReferences } from "../core/goal-types.js";
import { identityChain } from "./area-write.js";
import type { ProjectAreas } from "./project-areas.js";

type Scope = Pick<GoalDefinition, "projectId" | "areaIds" | "autonomyProfile" | "permissions">;
const fold = (path: string) => path.normalize("NFC").toLowerCase();

/** Identifies the global, project and Area policies that reach a goal. The choice of the goal is in its definition version. */
export function goalPolicyDigest({ store }: ControlRoomService, { projectId, areaIds }: Pick<GoalDefinition, "projectId" | "areaIds">): string {
  const ids = areaIds.length ? [...areaIds] : store.listAreas(projectId).filter(({ archivedAt }) => !archivedAt).map(({ id }) => id);
  const areas = ids.sort().map((id) => [id, store.getAreaAutonomy(id)] as const).filter(([, policy]) => policy !== null);
  return createHash("sha256").update(JSON.stringify([store.getAutonomy(null), store.getAutonomy(projectId), areas])).digest("hex");
}

/** Registrations, policies and physical folders as they are now. Shared by the planner and by the review of the plans. */
export function goalPlanContext(service: ControlRoomService, projectAreas: ProjectAreas, providers: readonly ProviderName[], definition: Scope, now: Date): GoalPlanContext {
  const project = service.getProject(definition.projectId);
  if (!project) throw statusError("Projeto não encontrado.", 404);
  const areas = projectAreas.overview(project.id);
  return {
    now,
    references: { project: { id: project.id, directoryIds: project.directories.map(({ id }) => id) }, areas, providers },
    autonomy: goalPlanAutonomy(service.store, definition, areas.filter(({ state }) => state === "active").map(({ id }) => id)),
    // Finds registered folders inside one another and aliases, which the registrations alone do not show.
    resolveScope: (target) => {
      const absolute = locate(project, areas, target);
      return absolute === null ? null : { targets: [{ path: fold(absolute.split(sep).join("/")), ids: identityChain(absolute) }] };
    }
  };
}

/**
 * What the registrations cannot show about the writes of a plan: a destination that goes through a link, and one that
 * physically reaches an Area whose own policy refuses it, even when the step names the project or another Area.
 */
export function physicalScopeIssues(service: ControlRoomService, definition: Scope, steps: readonly GoalStep[], context: GoalPlanContext): GoalPlanIssue[] {
  const project = service.getProject(definition.projectId);
  const { areas } = context.references;
  if (!project || !context.resolveScope) return [];
  const active = areas.filter(({ state }) => state === "active");
  const policies = goalPlanAutonomy(service.store, { ...definition, areaIds: [] }, active.map(({ id }) => id));
  const located = active.flatMap(({ id }) => context.resolveScope!({ areaId: id, directoryId: null, path: "." })?.targets.map(({ ids }) => ({ id, ids })) ?? []);
  const issues: GoalPlanIssue[] = [];
  for (const { id, status, permissions } of steps) {
    if (status === "completed") continue;
    const report = (severity: GoalPlanIssue["severity"], code: GoalPlanIssue["code"], message: string) => {
      if (!issues.some((item) => item.message === message)) issues.push({ code, severity, stepIds: [id], message });
    };
    const actions = (["create", "edit"] as const).filter((action) => permissions[action]);
    for (const target of permissions.targets) {
      const absolute = locate(project, areas, target);
      const scope = context.resolveScope(target)?.targets[0];
      if (absolute === null || !scope) { report("error", "write_scope", `Um destino de escrita da etapa ${id} não foi encontrado.`); continue; }
      if (crossesLink(absolute)) { report("error", "write_scope", `Um destino de escrita da etapa ${id} passa por um atalho para outro local.`); continue; }
      for (const area of located) {
        if (area.id === target.areaId) continue;
        const policy = policies.find(({ areaId }) => areaId === area.id)?.policy;
        const refuses = (path: string) => !policy || actions.some((action) => areaPathDecision(policy, path, action) === "deny");
        // The identities go from the item to the root, so the position is how deep the destination is inside the Area.
        const depth = scope.ids.indexOf(area.ids[0]!);
        const inside = depth === 0 ? "." : scope.path.split("/").slice(-depth).join("/");
        if (depth >= 0 && refuses(inside)) report("error", "policy_denied", `A etapa ${id} escreve dentro de uma Área cuja política não permite.`);
        else if (depth < 0 && area.ids.includes(scope.ids[0]!) && refuses(".")) {
          report("warning", "policy_partial", `O destino da etapa ${id} contém uma Área em que a política não permite escrever.`);
        }
      }
    }
  }
  return issues;
}

/** A missing Area or folder is null. The destination itself may not exist yet. */
function locate(project: LocalProject, areas: GoalReferences["areas"], { areaId, directoryId, path }: GoalWriteTarget): string | null {
  const area = areaId === null ? null : areas.find(({ id }) => id === areaId);
  const directory = project.directories.find(({ id }) => id === (area ? area.directoryId : directoryId ?? project.directories[0]?.id));
  if (area === undefined || !directory) return null;
  try { return resolve(realpathSync(directory.path), area?.path ?? ".", path); } catch { return null; }
}

/** Looks at the deepest item that exists. Everything below it would be created there. */
function crossesLink(absolute: string): boolean {
  for (let path = absolute; ; path = dirname(path)) {
    try { return fold(realpathSync(path)) !== fold(path); }
    catch {
      // Something is there but leads nowhere: a broken link, or an item that cannot be read.
      if (exists(path) || dirname(path) === path) return true;
    }
  }
}
function exists(path: string): boolean {
  try { lstatSync(path); return true; } catch { return false; }
}
