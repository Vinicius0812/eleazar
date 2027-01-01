import { randomUUID } from "node:crypto";

import { agentChanges, applyImport, skillChanges, type ConflictChoice, type ImportChange, type ImportOutcome, type ImportReview, type ParsedBundle } from "./catalog-bundle.js";
import type { AgentProfile, CatalogUse, Skill } from "./control-room.js";
import { conflict } from "./errors.js";
import { contentHash, type SkillCatalog } from "./skill-catalog.js";

export const undoLifetimeMs = 30 * 60_000;

export interface UndoGroup {
  /** Added by the import; undoing removes them. */
  removed: Array<{ id: string; name: string }>;
  /** Replaced by the import; undoing brings the original back, under its name of before. */
  restored: Array<{ id: string; name: string; changes: ImportChange[] }>;
}
export type UndoPreview = { available: false } | {
  available: true;
  /** Names the import this preview is about; the confirmation must repeat it. */
  revision: string;
  importedAt: string;
  expiresAt: string;
  /** Why it cannot be undone now. Empty when it can. */
  blocked: string[];
  skills: UndoGroup;
  agents: UndoGroup;
};
export interface UndoOutcome { skills: { removed: number; restored: number }; agents: { removed: number; restored: number }; }

interface Changed<Item> { added: Item[]; replaced: Array<{ before: Item; after: Item }>; }
interface LastImport {
  revision: string;
  importedAt: number;
  /** The whole catalog as the import left it. */
  fingerprint: string;
  skills: Changed<Skill>;
  agents: Changed<AgentProfile>;
  /** Skill names of before and after, to show the links of the agents. */
  skillsBefore: Array<Pick<Skill, "id" | "name">>;
  skillsAfter: Array<Pick<Skill, "id" | "name">>;
  /** Changed items, and the agents that receive a changed skill. */
  watched: Set<string>;
  /** Uses of those items that already existed when the import happened. */
  uses: Set<string>;
}

/**
 * The last import of one host, kept only in memory: restarting or expiring forgets it. Undoing is refused after any
 * other change to the catalog, so it never has to decide what to do with work that is not from the import.
 */
export class CatalogUndo {
  #last: LastImport | null = null;
  #timer: NodeJS.Timeout | undefined;

  constructor(private readonly now: () => number = Date.now) {}

  import(catalog: SkillCatalog, bundle: ParsedBundle, choice: ConflictChoice, review?: ImportReview): ImportOutcome {
    const { outcome, last } = catalog.change(() => {
      const before = { skills: catalog.listSkills(), agents: catalog.listAgents() };
      const outcome = applyImport(catalog, bundle, choice, review);
      return { outcome, last: this.#record(catalog, before) };
    });
    // Only after the commit. An import that changed nothing leaves the previous one as the last.
    if (last) this.#keep(last);
    return outcome;
  }

  preview(catalog: SkillCatalog): UndoPreview {
    const last = this.#current();
    if (!last) return { available: false };
    return {
      available: true, revision: last.revision, importedAt: new Date(last.importedAt).toISOString(), expiresAt: new Date(last.importedAt + undoLifetimeMs).toISOString(),
      blocked: blockers(catalog, last),
      skills: group(last.skills, (after, before) => skillChanges(after, before)),
      agents: group(last.agents, (after, before) => agentChanges(after, last.skillsAfter, before, last.skillsBefore))
    };
  }

  /** All or nothing, and only for the import the operator reviewed. A failure keeps it available. */
  apply(catalog: SkillCatalog, revision: string): UndoOutcome {
    const last = this.#current();
    if (!last || last.revision !== revision) throw conflict("Esta importação não pode mais ser desfeita: o prazo acabou ou houve outra depois. Nada foi alterado.");
    catalog.change(() => {
      // Checked again inside the change, so nothing can slip in between it and the writing.
      const reasons = blockers(catalog, last);
      if (reasons.length) throw conflict(`Nada foi desfeito. ${reasons.join(" ")}`);
      catalog.revert({ skills: last.skills.replaced.map(({ before }) => before), agents: last.agents.replaced.map(({ before }) => before),
        addedSkills: last.skills.added.map(({ id }) => id), addedAgents: last.agents.added.map(({ id }) => id) });
    });
    this.#forget();
    const count = ({ added, replaced }: Changed<unknown>) => ({ removed: added.length, restored: replaced.length });
    return { skills: count(last.skills), agents: count(last.agents) };
  }

  #record(catalog: SkillCatalog, before: { skills: Skill[]; agents: AgentProfile[] }): LastImport | null {
    const after = { skills: catalog.listSkills(), agents: catalog.listAgents() };
    const skills = changed(before.skills, after.skills);
    const agents = changed(before.agents, after.agents);
    const skillIds = new Set([...skills.added, ...skills.replaced.map((item) => item.after)].map(({ id }) => id));
    const agentIds = [...agents.added, ...agents.replaced.map((item) => item.after), ...after.agents.filter((agent) => agent.skillIds.some((id) => skillIds.has(id)))].map(({ id }) => id);
    const watched = new Set([...skillIds, ...agentIds]);
    if (!watched.size) return null;
    const names = (items: Skill[]) => items.map(({ id, name }) => ({ id, name }));
    return { revision: randomUUID(), importedAt: this.now(), fingerprint: fingerprint(catalog), skills, agents, skillsBefore: names(before.skills), skillsAfter: names(after.skills),
      watched, uses: new Set(catalog.uses().filter((use) => watched.has(use.itemId)).map(useKey)) };
  }

  #keep(last: LastImport): void {
    this.#forget();
    this.#last = last;
    // The originals may be private, so they do not stay in memory past the deadline.
    this.#timer = setTimeout(() => this.#forget(), undoLifetimeMs);
    this.#timer.unref();
  }

  #forget(): void { clearTimeout(this.#timer); this.#timer = undefined; this.#last = null; }

  #current(): LastImport | null {
    if (this.#last && this.now() >= this.#last.importedAt + undoLifetimeMs) this.#forget();
    return this.#last;
  }
}

function blockers(catalog: SkillCatalog, last: LastImport): string[] {
  const reasons: string[] = [];
  if (fingerprint(catalog) !== last.fingerprint) reasons.push("O catálogo mudou depois da importação.");
  const uses = catalog.uses().filter((use) => last.watched.has(use.itemId));
  const fresh = uses.filter((use) => !last.uses.has(useKey(use)));
  const count = (items: CatalogUse[]) => new Set(items.map((use) => use.sourceId)).size;
  const tasks = count(fresh.filter((use) => use.source === "task"));
  const chats = count(fresh.filter((use) => use.source !== "task"));
  const active = count(uses.filter((use) => use.active));
  if (tasks) reasons.push(`${tasks} tarefa(s) criada(s) depois usam itens afetados.`);
  if (chats) reasons.push(`${chats} mensagem(ns) ou proposta(s) do chat passaram a citar itens afetados.`);
  if (active) reasons.push(`${active} tarefa(s) em andamento usam itens afetados.`);
  return reasons;
}

function useKey(use: CatalogUse): string { return JSON.stringify([use.source, use.sourceId, use.itemId]); }

/** Every field counts, dates included: an edit undone by hand is still a later change. */
function fingerprint(catalog: SkillCatalog): string {
  const byId = <Item extends { id: string }>(items: Item[]) => [...items].sort((a, b) => a.id < b.id ? -1 : 1);
  return contentHash(JSON.stringify([byId(catalog.listSkills()), byId(catalog.listAgents())]));
}

function changed<Item extends { id: string }>(before: readonly Item[], after: readonly Item[]): Changed<Item> {
  const previous = new Map(before.map((item) => [item.id, item]));
  const result: Changed<Item> = { added: [], replaced: [] };
  for (const item of after) {
    const original = previous.get(item.id);
    if (!original) result.added.push(item);
    else if (JSON.stringify(original) !== JSON.stringify(item)) result.replaced.push({ before: original, after: item });
  }
  return result;
}

function group<Item extends { id: string; name: string }>({ added, replaced }: Changed<Item>, changes: (after: Item, before: Item) => ImportChange[]): UndoGroup {
  return { removed: added.map(({ id, name }) => ({ id, name })), restored: replaced.map(({ before, after }) => ({ id: before.id, name: before.name, changes: changes(after, before) })) };
}
