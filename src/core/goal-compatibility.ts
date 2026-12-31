import type { ProviderDescriptor, ProviderName } from "./contracts.js";
import { assessIsolation } from "./isolation.js";

export interface GoalCapability { eligible: boolean; reason: string }
/** What a provider may do in a goal, only from the policy its reviewed adapter declares. It says nothing about login or quota. */
export interface GoalCompatibility {
  provider: ProviderName;
  label: string;
  read: GoalCapability;
  write: GoalCapability;
  checks: {
    acp: boolean;
    /** The host answers each read and edit, file by file, before it happens. */
    perActionMediation: boolean;
    /** The session applies the policy of the goal. */
    autonomyPolicy: boolean;
    /** Edits may be limited to the scope of one turn. */
    scopedEdits: boolean;
    /** The adapter controls which tools exist in the session. */
    toolDenial: boolean;
  };
  /** No adapter confines the agent process with the operating system. */
  osSandbox: false;
}

export function goalCompatibility(descriptor: ProviderDescriptor): GoalCompatibility {
  const isolation = assessIsolation(descriptor, "area");
  const checks = {
    acp: descriptor.transport === "acp", perActionMediation: isolation.eligible, autonomyPolicy: descriptor.supportsAutonomy === true,
    scopedEdits: descriptor.editPolicies?.includes("scope") === true, toolDenial: descriptor.supportsToolDenial === true
  };
  const base = { provider: descriptor.id, label: descriptor.label, checks, osSandbox: false as const };
  const refuse = (reason: string): GoalCapability => ({ eligible: false, reason });
  if (!isolation.eligible) return { ...base, read: refuse(isolation.reason), write: refuse(isolation.reason) };
  if (!checks.autonomyPolicy) {
    const refused = refuse("O provedor não aplica a política da meta na sessão.");
    return { ...base, read: refused, write: refused };
  }
  const read: GoalCapability = { eligible: true, reason: isolation.reason };
  return { ...base, read, write: checks.scopedEdits && checks.toolDenial ? read
    : refuse("O provedor não comprova que cada escrita passa pelo Eleazar antes de acontecer.") };
}
