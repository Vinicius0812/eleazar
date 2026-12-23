/** Shared by the local host and the settings preview. */
export type AutonomyAction = "read" | "create" | "edit";
export type AutonomyDecision = "allow" | "ask" | "deny";
export interface AutonomyPath { path: string; access: "read-only" | "review" | "deny"; }
export interface AutonomyPolicy {
  profile: "supervised" | "automatic" | "advanced";
  rules: Partial<Record<AutonomyAction, AutonomyDecision>>;
  paths: AutonomyPath[];
}
export interface EffectiveAutonomy extends AutonomyPolicy { rules: Required<AutonomyPolicy["rules"]>; }

export function isValidAutonomyPath(path: string): boolean {
  return path.length > 0 && path.length <= 512 && path === path.normalize("NFC") &&
    !/[\\:*?"<>|\[\]{}\p{Cc}\p{Cf}\p{Cs}]/u.test(path) &&
    path.split("/").every((part) => part && part.length <= 255 && part.trim() === part && !part.endsWith(".") &&
      !/^(?:\.git$|(?:con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])(?:\.|$))|~\d+(?:\.|$)/i.test(part));
}

export function isDuplicateAutonomyPath(paths: string[]): boolean {
  return new Set(paths).size !== paths.length;
}

export function previewPolicy(policy: AutonomyPolicy | null, parent: AutonomyPolicy | null = null): EffectiveAutonomy | null {
  if (!policy) return parent && previewPolicy(parent);
  const { profile } = policy;
  const write = profile === "automatic" ? "allow" : "ask";
  const base: EffectiveAutonomy["rules"] = { read: "allow", create: write, edit: write };
  if (profile !== "advanced") return { profile, rules: base, paths: policy.paths };
  const inherited = parent && previewPolicy(parent);
  // Keep both spellings for case-sensitive roots. The adapter checks all matching ancestors.
  const paths = new Map((inherited?.paths ?? []).map((item) => [item.path, item]));
  const rank = { review: 0, "read-only": 1, deny: 2 };
  for (const item of policy.paths) {
    const previous = paths.get(item.path);
    if (!previous || rank[item.access] > rank[previous.access]) paths.set(item.path, item);
  }
  return { profile, rules: { ...(inherited?.rules ?? base), ...policy.rules }, paths: [...paths.values()] };
}
