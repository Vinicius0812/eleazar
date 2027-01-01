import type { AgentProfile, Skill, SkillSource } from "./control-room.js";
import { isProviderName } from "./contracts.js";
import { skillSources } from "./control-room.js";
import { redactSecrets } from "./coordination-review.js";
import { conflict } from "./errors.js";
import { contentHash, maxInstructionChars, maxSkillChars, slugify, type SkillCatalog } from "./skill-catalog.js";
import { parseFrontmatter } from "./frontmatter.js";
import { diffLines, type DiffLine } from "./text-diff.js";

/**
 * The catalog as files, the format used both to export and to import:
 *
 *   eleazar.json               { "format": "eleazar-catalog", "version": 1 }  (optional on import)
 *   skills/<nome>/SKILL.md     frontmatter name, description and origin, then the instructions
 *   agents/<nome>.json         { name, role, instructions, skills: [skill names], provider, model }
 *
 * On import any `SKILL.md` counts as a skill (its folder names it when the header has no name), so a
 * folder of Claude or Codex skills can be imported as it is.
 */
export interface BundleFile { path: string; text: string; }
export interface BundleSkill { name: string; description: string; content: string; origin: SkillSource; path: string; }
export interface BundleAgent { name: string; role: string; instructions: string; skills: string[]; provider: string | null; model: string | null; path: string; }
export interface ParsedBundle { skills: BundleSkill[]; agents: BundleAgent[]; ignored: string[]; warnings: string[]; }

export type ImportStatus = "new" | "same" | "conflict";
export type ConflictChoice = "skip" | "replace" | "duplicate";
export type ImportField = "name" | "description" | "content" | "role" | "instructions" | "skills" | "provider" | "model";
/** What differs in one field, from the current item to the imported one. Text that looks like a secret is left out. */
export interface ImportChange { field: ImportField; lines: DiffLine[]; redacted: boolean; }
interface ImportItem {
  /** Names the item in the decisions. Valid only together with the revision of the same preview. */
  id: string;
  name: string;
  status: ImportStatus;
  path: string;
  /** Only for a conflict: what it would change, and the name of the copy when every conflict is duplicated. */
  changes?: ImportChange[];
  duplicateName?: string;
  /** Free names for the copy, in order. The real one is the first not used by an earlier duplicated item. */
  duplicateNames?: string[];
}
export interface ImportPreview {
  /** Fingerprint of the files and of the catalog they were compared with. */
  revision: string;
  skills: Array<ImportItem & { origin: SkillSource }>;
  agents: Array<ImportItem & { skills: string[]; missingSkills: string[] }>;
  ignored: string[];
  warnings: string[];
}
/** What the operator saw and chose. `decisions` go by item id; a conflict without one follows the choice of the whole import. */
export interface ImportReview { revision: string; decisions: ReadonlyMap<string, ConflictChoice>; }
export interface ImportOutcome { skills: { added: string[]; replaced: string[]; skipped: string[] }; agents: { added: string[]; replaced: string[]; skipped: string[] }; warnings: string[]; }

export const bundleFormat = { format: "eleazar-catalog", version: 1 } as const;

export function exportBundle(skills: readonly Skill[], agents: readonly AgentProfile[]): BundleFile[] {
  const files: BundleFile[] = [{ path: "eleazar.json", text: `${JSON.stringify({ ...bundleFormat, exportedAt: new Date().toISOString(), skills: skills.length, agents: agents.length }, null, 2)}\n` }];
  const folders = uniqueNames(skills.map((skill) => slugify(skill.name)));
  skills.forEach((skill, index) => {
    const header = ["---", `name: ${yamlValue(skill.name)}`, `description: ${yamlValue(skill.description)}`, `origin: ${skill.source}`, "---", ""].join("\n");
    files.push({ path: `skills/${folders[index]}/SKILL.md`, text: `${header}\n${skill.content.trim()}\n` });
  });
  const agentFiles = uniqueNames(agents.map((agent) => slugify(agent.name)));
  agents.forEach((agent, index) => {
    const body = { name: agent.name, role: agent.role, instructions: agent.instructions,
      skills: agent.skillIds.map((id) => skills.find((skill) => skill.id === id)?.name).filter((name): name is string => Boolean(name)),
      provider: agent.provider, model: agent.model };
    files.push({ path: `agents/${agentFiles[index]}.json`, text: `${JSON.stringify(body, null, 2)}\n` });
  });
  return files;
}

export function parseBundle(files: readonly BundleFile[]): ParsedBundle {
  const parsed: ParsedBundle = { skills: [], agents: [], ignored: [], warnings: [] };
  for (const file of files) {
    const path = file.path.replaceAll("\\", "/").replace(/^\/+/, "");
    const parts = path.split("/");
    const name = parts.at(-1) ?? "";
    if (name.toLowerCase() === "skill.md") {
      const { fields, body } = parseFrontmatter(file.text);
      const folder = parts.at(-2);
      const skillName = (fields.name || folder || "").trim();
      if (!skillName || !body.trim()) { parsed.warnings.push(`${path}: sem nome ou sem conteudo; ignorado.`); continue; }
      const origin = (skillSources as readonly string[]).includes(fields.origin ?? "") ? fields.origin as SkillSource : "eleazar";
      if (body.trim().length > maxSkillChars) { parsed.warnings.push(`${path}: a skill passa de ${maxSkillChars} caracteres; ignorada.`); continue; }
      const skill = { name: skillName.slice(0, 120).trim(), description: (fields.description ?? "").trim().slice(0, 1_000), content: body.trim(), origin, path };
      if (parsed.skills.some((item) => key(item.name) === key(skill.name) && sameSkill(item, skill))) { parsed.warnings.push(`${path}: copia identica de outra skill dos arquivos; lida uma vez.`); continue; }
      parsed.skills.push(skill);
      continue;
    }
    if (name.toLowerCase().endsWith(".json") && parts.includes("agents")) {
      try {
        const value = JSON.parse(file.text) as Record<string, unknown>;
        if (typeof value.name !== "string" || !value.name.trim()) throw new Error("sem nome");
        // In the form the catalog keeps, so an agent exported from here compares as identical.
        const instructions = typeof value.instructions === "string" ? value.instructions.trim() : "";
        if (instructions.length > maxInstructionChars) throw new Error(`instrucoes acima de ${maxInstructionChars} caracteres`);
        const provider = typeof value.provider === "string" ? value.provider.trim() || null : null;
        if (provider && !isProviderName(provider)) throw new Error("provedor invalido");
        parsed.agents.push({ name: value.name.trim().slice(0, 80).trim(), role: typeof value.role === "string" ? value.role.trim().slice(0, 200) : "", instructions,
          skills: Array.isArray(value.skills) ? value.skills.filter((item): item is string => typeof item === "string" && Boolean(item.trim())) : [],
          provider, model: provider && typeof value.model === "string" ? value.model.trim() || null : null, path });
      } catch (error) {
        // The message of a JSON error quotes the file, which may hold a secret.
        const reason = error instanceof Error && !(error instanceof SyntaxError) && !(error instanceof TypeError) ? error.message : "JSON invalido";
        parsed.warnings.push(`${path}: agente invalido (${reason}); ignorado.`);
      }
      continue;
    }
    if (name !== "eleazar.json") parsed.ignored.push(path);
  }
  return parsed;
}

/** What importing would do, without changing anything. Matching is by name, ignoring case. */
export function previewImport(catalog: SkillCatalog, bundle: ParsedBundle): ImportPreview {
  return planImport(catalog, bundle).preview;
}

/** The preview and, for each item of the bundle, the one of the catalog it was compared with. */
function planImport(catalog: SkillCatalog, bundle: ParsedBundle) {
  const skills = catalog.listSkills();
  const agents = catalog.listAgents();
  const known = new Set([...skills, ...bundle.skills].map((skill) => key(skill.name)));
  const currentSkills = matchByName(skills, bundle.skills, sameSkill);
  const currentAgents = matchByName(agents, bundle.agents, (current, item) => sameAgent(current, item, skills));
  // Names of the catalog and of the files are never offered to a copy, whatever is decided about their items.
  const skillCopy = copyNames([...skills, ...bundle.skills].map((item) => item.name), 120);
  const agentCopy = copyNames([...agents, ...bundle.agents].map((item) => item.name), 80);
  const preview: ImportPreview = {
    revision: contentHash(JSON.stringify([bundle.skills, bundle.agents,
      skills.map(({ id, name, description, content }) => [id, name, description, content]),
      agents.map(({ id, name, role, instructions, skillIds, provider, model }) => [id, name, role, instructions, skillIds, provider, model])])),
    skills: bundle.skills.map((item, index) => {
      const current = currentSkills[index];
      const base = { id: `skill:${index}`, name: item.name, origin: item.origin, path: item.path };
      if (!current) return { ...base, status: "new" };
      if (sameSkill(current, item)) return { ...base, status: "same" };
      return { ...base, status: "conflict", ...skillCopy(item.name),
        changes: changesOf([["name", current.name, item.name], ["description", current.description, item.description], ["content", current.content.trim(), item.content]]) };
    }),
    agents: bundle.agents.map((item, index) => {
      const current = currentAgents[index];
      const base = { id: `agent:${index}`, name: item.name, path: item.path, skills: item.skills, missingSkills: item.skills.filter((name) => !known.has(key(name))) };
      if (!current) return { ...base, status: "new" };
      if (sameAgent(current, item, skills)) return { ...base, status: "same" };
      return { ...base, status: "conflict", ...agentCopy(item.name),
        changes: changesOf([["name", current.name, item.name], ["role", current.role, item.role], ["instructions", current.instructions, item.instructions],
          ["skills", nameLines(skillNames(current, skills)), nameLines(item.skills)], ["provider", current.provider ?? "", item.provider ?? ""], ["model", current.model ?? "", item.model ?? ""]]) };
    }),
    ignored: bundle.ignored,
    warnings: bundle.warnings,
  };
  return { preview, currentSkills, currentAgents };
}

/**
 * Applies the bundle, all of it or nothing. New items are added, identical ones left alone, and items
 * that exist with different content follow their own decision or, without one, `choice`: keep the
 * current one, replace it, or keep both (the imported copy gets " (importada)" in its name).
 *
 * With a `review`, the import is refused when the files or the catalog are not the ones of that preview.
 * Requests without it come from older clients, which only know the choice for the whole import.
 */
export function applyImport(catalog: SkillCatalog, bundle: ParsedBundle, choice: ConflictChoice, review?: ImportReview): ImportOutcome {
  // The comparison is made again inside the change, so nothing can slip in between it and the writing.
  return catalog.change(() => {
    const { preview, currentSkills, currentAgents } = planImport(catalog, bundle);
    if (review && review.revision !== preview.revision) throw conflict("O catálogo ou os arquivos mudaram desde a prévia. Nada foi importado. Atualize a prévia e revise de novo.");
    const conflicts = new Set([...preview.skills, ...preview.agents].filter((item) => item.status === "conflict").map((item) => item.id));
    for (const id of review?.decisions.keys() ?? []) if (!conflicts.has(id)) throw new Error("Decisao para um item que nao esta em conflito.");
    const actionFor = (item: ImportItem): ConflictChoice | "add" => item.status === "new" ? "add" : item.status === "same" ? "skip" : review?.decisions.get(item.id) ?? choice;
    refuseSharedTargets(preview.skills.map((item, index) => ({ item, target: currentSkills[index]?.id, replaces: actionFor(item) === "replace" })));
    refuseSharedTargets(preview.agents.map((item, index) => ({ item, target: currentAgents[index]?.id, replaces: actionFor(item) === "replace" })));
    const skillCopies = chosenCopies(preview.skills.filter((item) => actionFor(item) === "duplicate"));
    const agentCopies = chosenCopies(preview.agents.filter((item) => actionFor(item) === "duplicate"));

    const outcome: ImportOutcome = { skills: { added: [], replaced: [], skipped: [] }, agents: { added: [], replaced: [], skipped: [] }, warnings: [...bundle.warnings] };
    /** Where each skill of the bundle ended up, so its agents follow that one: the copy, when both were kept. */
    const landed = new Map<string, string>();
    bundle.skills.forEach((item, index) => {
      const planned = preview.skills[index]!;
      const action = actionFor(planned);
      const current = currentSkills[index];
      const input = { name: item.name, description: item.description, content: item.content };
      let id: string;
      if (current && action === "skip") { id = current.id; outcome.skills.skipped.push(item.name); }
      else if (current && action === "replace") { id = catalog.updateSkill(current.id, input).id; outcome.skills.replaced.push(item.name); }
      else {
        const name = skillCopies.get(planned.id) ?? item.name;
        id =catalog.createSkill({ ...input, name }, item.origin).id;
        outcome.skills.added.push(name);
      }
      if (!landed.has(key(item.name))) landed.set(key(item.name), id);
    });
    const skills = catalog.listSkills();
    bundle.agents.forEach((item, index) => {
      const planned = preview.agents[index]!;
      const action = actionFor(planned);
      const current = currentAgents[index];
      if (action === "skip") { outcome.agents.skipped.push(item.name); return; }
      const linked = (name: string) => {
        const named = skills.filter((skill) => key(skill.name) === key(name));
        // Among current skills of the same name, the one this agent already uses.
        return landed.get(key(name)) ?? (named.find((skill) => current?.skillIds.includes(skill.id)) ?? named[0])?.id;
      };
      const skillIds = item.skills.map(linked).filter((id): id is string => Boolean(id));
      if (planned.missingSkills.length) outcome.warnings.push(`${item.name}: skills nao encontradas (${planned.missingSkills.join(", ")}); o agente entrou sem elas.`);
      const input = { name: item.name, role: item.role, instructions: item.instructions, skillIds, provider: item.provider, model: item.model };
      if (current && action === "replace") { catalog.updateAgent(current.id, input); outcome.agents.replaced.push(item.name); return; }
      const name = agentCopies.get(planned.id) ?? item.name;
      catalog.createAgent({ ...input, name });
      outcome.agents.added.push(name);
    });
    return outcome;
  });
}

function key(name: string): string { return name.trim().toLocaleLowerCase(); }

/**
 * The current item for each imported one. The catalog may hold two items with the same name (a skill from Claude
 * and another from Codex): an identical one is preferred, and each is taken once while there are others.
 */
function matchByName<Current extends { name: string }, Item extends { name: string }>(current: readonly Current[], items: readonly Item[], same: (current: Current, item: Item) => boolean): Array<Current | undefined> {
  const byName = new Map<string, Current[]>();
  for (const candidate of current) byName.set(key(candidate.name), [...byName.get(key(candidate.name)) ?? [], candidate]);
  const taken = new Set<Current>();
  const take = (found: Current | undefined) => { if (found) taken.add(found); return found; };
  const identical = items.map((item) => take(byName.get(key(item.name))?.find((candidate) => !taken.has(candidate) && same(candidate, item))));
  return items.map((item, index) => {
    const named = byName.get(key(item.name)) ?? [];
    return identical[index] ?? take(named.find((candidate) => !taken.has(candidate)) ?? named[0]);
  });
}

/** Two imported items with the same name would overwrite each other, and only the last would remain. */
function refuseSharedTargets(items: ReadonlyArray<{ item: ImportItem; target: string | undefined; replaces: boolean }>): void {
  for (const { item, target } of items.filter(({ replaces }) => replaces)) {
    if (items.some((other) => other.item !== item && other.target === target && (other.replaces || other.item.status === "same"))) {
      throw conflict(`Os arquivos trazem mais de um item com o nome "${item.name}" para o mesmo item atual. Nada foi importado. Substitua com um só e ignore ou duplique o outro.`);
    }
  }
}

/** Line endings do not count: the same file may come from Windows or not. */
const plain = (text: string) => text.replaceAll("\r\n", "\n").trim();

function sameSkill(current: Pick<Skill, "description" | "content">, item: Pick<Skill, "description" | "content">): boolean {
  return plain(current.content) === plain(item.content) && plain(current.description) === plain(item.description);
}

function skillNames(agent: AgentProfile, skills: ReadonlyArray<Pick<Skill, "id" | "name">>): string[] {
  return agent.skillIds.map((id) => skills.find((skill) => skill.id === id)?.name ?? "").filter(Boolean);
}

function nameLines(names: readonly string[]): string { return [...new Set(names.map((name) => name.trim()))].sort((a, b) => a.localeCompare(b)).join("\n"); }

function sameAgent(current: AgentProfile, item: BundleAgent, skills: readonly Skill[]): boolean {
  const names = (list: readonly string[]) => [...new Set(list.map(key))].sort().join("\0");
  return current.role === item.role && plain(current.instructions) === plain(item.instructions) && current.provider === item.provider && current.model === item.model
    && names(skillNames(current, skills)) === names(item.skills);
}

/** What changes from one version of a skill to the other. */
export function skillChanges(from: Skill, to: Skill): ImportChange[] {
  return changesOf([["name", from.name, to.name], ["description", from.description, to.description], ["content", from.content, to.content]]);
}

/** The same for an agent. Each version names its links by the skills of its own time. */
export function agentChanges(from: AgentProfile, fromSkills: ReadonlyArray<Pick<Skill, "id" | "name">>, to: AgentProfile, toSkills: ReadonlyArray<Pick<Skill, "id" | "name">>): ImportChange[] {
  return changesOf([["name", from.name, to.name], ["role", from.role, to.role], ["instructions", from.instructions, to.instructions],
    ["skills", nameLines(skillNames(from, fromSkills)), nameLines(skillNames(to, toSkills))], ["provider", from.provider ?? "", to.provider ?? ""], ["model", from.model ?? "", to.model ?? ""]]);
}

function changesOf(fields:ReadonlyArray<readonly [ImportField, string, string]>): ImportChange[] {
  return fields.filter(([, before, after]) => plain(before) !== plain(after)).map(([field, before, after]) => {
    const [shownBefore, shownAfter] = [redactSecrets(before), redactSecrets(after)];
    return { field, lines: diffLines(shownBefore, shownAfter), redacted: shownBefore !== before || shownAfter !== after };
  });
}

/**
 * Offers free names to each copy, within the limit of the catalog. Each list ends with a name not offered to
 * any earlier item, so there is always one left whatever was decided about those.
 */
function copyNames(taken: readonly string[], limit: number): (name: string) => { duplicateName: string; duplicateNames: string[] } {
  const reserved = new Set(taken.map(key));
  const offered = new Set<string>();
  return (name) => {
    const duplicateNames: string[] = [];
    for (let index = 1; ; index += 1) {
      const suffix = index === 1 ? " (importada)" : ` (importada ${index})`;
      const candidate = `${name.slice(0, limit - suffix.length).trimEnd()}${suffix}`;
      if (reserved.has(key(candidate))) continue;
      duplicateNames.push(candidate);
      if (!offered.has(key(candidate))) { offered.add(key(candidate)); return { duplicateName: candidate, duplicateNames }; }
    }
  };
}

/** The name of each copy that will be made, by item id. The import dialog follows the same rule to show it. */
function chosenCopies(duplicated: readonly ImportItem[]): Map<string, string> {
  const used = new Set<string>();
  const chosen = new Map<string, string>();
  for (const item of duplicated) {
    const name = item.duplicateNames?.find((candidate) => !used.has(key(candidate)));
    if (!name) throw new Error("Nao ha nome livre para a copia.");
    used.add(key(name));
    chosen.set(item.id, name);
  }
  return chosen;
}

function uniqueNames(names: readonly string[]): string[] {
  const seen = new Map<string, number>();
  return names.map((name) => { const count = (seen.get(name) ?? 0) + 1; seen.set(name, count); return count === 1 ? name : `${name}-${count}`; });
}

function yamlValue(value: string): string {
  const single = value.replace(/\r?\n/g, " ").trim();
  return /^[\w .,()À-ÿ/-]*$/.test(single) && !single.startsWith("-") ? single : JSON.stringify(single);
}
