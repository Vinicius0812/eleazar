import { z } from "zod";
import type { EditPolicy } from "./contracts.js";
import { isDuplicateAutonomyPath, isValidAutonomyPath, previewPolicy, type AutonomyPolicy, type EffectiveAutonomy } from "./autonomy-rules.js";
export type { AutonomyPolicy, EffectiveAutonomy } from "./autonomy-rules.js";

const action = z.enum(["allow", "ask", "deny"]);
const rules = z.strictObject({ read: action, create: action, edit: action });
const pathRule = z.strictObject({
  path: z.string().refine(isValidAutonomyPath),
  access: z.enum(["read-only", "review", "deny"])
});
const policySchema = z.strictObject({
  profile: z.enum(["supervised", "automatic", "advanced"]),
  rules: rules.partial(),
  paths: z.array(pathRule).max(100)
});
const effectiveSchema = policySchema.extend({ rules, paths: z.array(pathRule).max(200) });

export function parseAutonomy(input: unknown): AutonomyPolicy {
  const result = policySchema.safeParse(input);
  if (!result.success) throw new Error("Política inválida. Revise o perfil, as regras e os caminhos relativos separados por /.");
  const { profile, rules, paths } = result.data;
  if (profile !== "advanced" && Object.keys(rules).length) throw new Error("Regras personalizadas exigem o perfil avançado.");
  if (isDuplicateAutonomyPath(paths.map(({ path }) => path))) throw new Error("Há caminhos repetidos na política.");
  return { profile, paths, rules: {
    ...(rules.read ? { read: rules.read } : {}), ...(rules.create ? { create: rules.create } : {}), ...(rules.edit ? { edit: rules.edit } : {})
  } };
}

/** Only schema-approved fields may be copied into the execution audit. */
export function recordedAutonomy(input: unknown): EffectiveAutonomy | undefined {
  return effectiveSchema.safeParse(input).data;
}

interface PolicyReader { getAutonomy(projectId: string | null): AutonomyPolicy | null; }

export function autonomySettings(store: PolicyReader, projectId: string | null) {
  const global = store.getAutonomy(null);
  const project = projectId ? store.getAutonomy(projectId) : null;
  return { global, project, effective: previewPolicy(project, global) };
}

export function turnAutonomy(store: PolicyReader, projectId: string, mode: EditPolicy): EffectiveAutonomy | undefined {
  const { effective } = autonomySettings(store, projectId);
  if (!effective) return undefined;
  if (mode === "review") {
    for (const key of ["create", "edit"] as const) {
      if (effective.rules[key] === "allow") effective.rules[key] = "ask";
    }
  }
  return effective;
}
