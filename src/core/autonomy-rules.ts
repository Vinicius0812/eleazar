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

/** Rebase inherited paths onto an Area and combine its additional restrictions. */
export function previewAreaPolicy(area: AutonomyPolicy | null, parent: EffectiveAutonomy | null, areaPath: string): EffectiveAutonomy | null {
  if (!area && !parent) return null;
  const local = area && previewPolicy(area, parent);
  const inherited = parent && { ...parent, rules: { ...parent.rules }, paths: [] as AutonomyPath[] };
  const rank = { allow: 0, ask: 1, deny: 2 };
  const pathRank = { review: 0, "read-only": 1, deny: 2 };
  const fold = (value: string) => value.normalize("NFC").toLowerCase();
  const baseParts = areaPath.split("/");
  const matches = (parts: string[], prefix: string[]) => prefix.length <= parts.length &&
    prefix.every((part, index) => fold(part) === fold(parts[index]!));
  const paths = new Map<string, AutonomyPath>();
  const add = (entry: AutonomyPath) => {
    const key = entry.path;
    const previous = paths.get(key);
    if (!previous || pathRank[entry.access] > pathRank[previous.access]) paths.set(key, entry);
  };
  for (const entry of parent?.paths ?? []) {
    const parts = entry.path.split("/");
    if (matches(baseParts, parts)) {
      if (!inherited) continue;
      if (entry.access === "deny") inherited.rules = { read: "deny", create: "deny", edit: "deny" };
      else if (entry.access === "read-only") {
        inherited.rules.create = "deny";
        inherited.rules.edit = "deny";
      } else {
        if (rank[inherited.rules.create] < rank.ask) inherited.rules.create = "ask";
        if (rank[inherited.rules.edit] < rank.ask) inherited.rules.edit = "ask";
      }
    } else if (matches(parts, baseParts)) add({ ...entry, path: parts.slice(baseParts.length).join("/") });
  }
  for (const entry of area?.paths ?? []) add(entry);
  const inheritedRules = inherited?.rules;
  const localRules = local?.rules;
  const rules: EffectiveAutonomy["rules"] = {
    read: inheritedRules && localRules ? rank[inheritedRules.read] > rank[localRules.read] ? inheritedRules.read : localRules.read : (inheritedRules?.read ?? localRules!.read),
    create: inheritedRules && localRules ? rank[inheritedRules.create] > rank[localRules.create] ? inheritedRules.create : localRules.create : (inheritedRules?.create ?? localRules!.create),
    edit: inheritedRules && localRules ? rank[inheritedRules.edit] > rank[localRules.edit] ? inheritedRules.edit : localRules.edit : (inheritedRules?.edit ?? localRules!.edit)
  };
  return { profile: area?.profile ?? parent!.profile, rules, paths: [...paths.values()] };
}

/** Host-created context must omit paths that an Area agent may not read. */
export function autonomyAllowsRead(policy: EffectiveAutonomy | null | undefined, relativePath: string): boolean {
  return areaPathDecision(policy, relativePath, "read") === "allow";
}

/** Conservative UI/host preview for a path relative to an Area. */
export function areaPathDecision(policy: EffectiveAutonomy | null | undefined, relativePath: string,
  action: AutonomyAction): AutonomyDecision {
  if (!policy) return "allow";
  let decision = policy.rules[action];
  const target = relativePath.normalize("NFC").toLowerCase().split("/");
  for (const entry of policy.paths) {
    if (!entry.path.normalize("NFC").toLowerCase().split("/").every((part, index) => target[index] === part)) continue;
    if (entry.access === "deny" || action !== "read" && entry.access === "read-only") return "deny";
    if (action !== "read" && entry.access === "review" && decision === "allow") decision = "ask";
  }
  return decision;
}
