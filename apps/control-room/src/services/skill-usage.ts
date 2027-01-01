import type { AgentProfile, Skill, Task } from "./contracts.js";

/** Who depends on a skill, read from the links the catalog and the tasks already keep. */
export type UsageFilter = "all" | "used" | "unused";

export function agentsUsing(skillId: string, agents: readonly AgentProfile[]): AgentProfile[] {
  return agents.filter((agent) => agent.skillIds.includes(skillId));
}

/** Tasks that chose the skill themselves and may still start a round. Links through an agent are not counted here. */
export function openTasksUsing(skillId: string, tasks: readonly Task[]): Task[] {
  return tasks.filter((task) => task.status !== "completed" && task.status !== "cancelled" && task.skillIds?.includes(skillId));
}

/** The import matches skills by name in the same way (see src/core/catalog-bundle.ts). */
export function skillNamed(name: string, skills: readonly Skill[]): Skill | undefined {
  const key = (value: string) => value.trim().toLocaleLowerCase();
  return skills.find((skill) => key(skill.name) === key(name));
}

export function namesOf(agents: readonly AgentProfile[], limit = 5): string {
  const names = agents.slice(0, limit).map((agent) => agent.name).join(", ");
  return agents.length > limit ? `${names} e mais ${agents.length - limit}` : names;
}

/** `agents` is null when the links could not be read: that is never presented as "not used". */
export function usageLabel(skillId: string, agents: readonly AgentProfile[] | null): string {
  if (!agents) return "Uso não verificado";
  const count = agentsUsing(skillId, agents).length;
  return count ? `Usada por ${count} agente${count === 1 ? "" : "s"}` : "Nenhum agente usa";
}

export function deletionWarning(skill: Skill, agents: readonly AgentProfile[] | null, tasks: readonly Task[]): string {
  const using = agents ? agentsUsing(skill.id, agents) : [];
  const open = openTasksUsing(skill.id, tasks).length;
  return [
    `Excluir a skill "${skill.name}" do Eleazar?`,
    !agents ? "Não foi possível conferir quais agentes a usam. Ela sairá de todos eles."
      : using.length ? `Ela sairá de ${using.length} agente(s): ${namesOf(using)}.` : "Nenhum agente a usa.",
    ...(open ? [`${open} tarefa(s) em aberto a escolheram diretamente e seguirão sem ela nas novas rodadas.`] : []),
    "O histórico de tarefas e rodadas não é apagado.",
    ...(skill.sourcePath ? ["O arquivo original não é apagado."] : []),
  ].join("\n\n");
}
