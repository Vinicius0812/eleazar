import type { AgentRunRequest, AgentUpdate } from "../core/contracts.js";
import type { ControlRoomService } from "../core/control-room-service.js";
import type { ControlRoomTask, LocalProjectDirectory } from "../core/control-room.js";

function projectDirectories(service: ControlRoomService, task: ControlRoomTask): LocalProjectDirectory[] {
  const project = service.getProject(task.projectId);
  if (!project) throw new Error("Projeto local nao encontrado.");
  return project.directories;
}

export function targetDirectory(service: ControlRoomService, task: ControlRoomTask): LocalProjectDirectory {
  const directory = projectDirectories(service, task).find((item) => item.id === task.targetDirectoryId);
  if (!directory) throw new Error("Diretorio-alvo da tarefa nao encontrado.");
  return directory;
}

export function taskDirectories(service: ControlRoomService, task: ControlRoomTask): LocalProjectDirectory[] {
  const directories = projectDirectories(service, task);
  return task.directoryIds.map((id) => directories.find((directory) => directory.id === id)).filter((directory): directory is LocalProjectDirectory => Boolean(directory));
}

/** The policy and folders of a turn, as kept in its history. */
export function editPolicyUpdate({ editPolicy, autonomy }: Pick<AgentRunRequest, "editPolicy" | "autonomy">, roots: string[], sessionId = ""): AgentUpdate {
  return { sessionId, kind: "edit_policy", payload: { mode: editPolicy, roots, scopeExpansion: false, ...(autonomy ? { autonomy } : {}) } };
}

export function makeRunRequest(task: ControlRoomTask, directory: LocalProjectDirectory, branch: string | null, followUp?: string, resumed = false, briefing = ""): AgentRunRequest {
  return {
    cwd: directory.path,
    taskKind: task.kind,
    prompt: [
      `Tarefa Eleazar: ${task.title}`,
      `Diretorio autorizado: ${directory.path}`,
      ...(branch ? [`Branch da tarefa: ${branch} (worktree isolada; nao troque de branch nem crie commits, o operador faz o commit pelo Eleazar).`] : []),
      "Execute somente o pedido abaixo no diretorio autorizado. Nao faca push, merge, deploy, publicacao, login, logout ou leitura de credenciais. Relate de forma objetiva o resultado e os testes executados.",
      // A resumed session already received the agent profile and skills in its first turn.
      ...(briefing && !resumed ? ["", briefing] : []),
      "",
      // Without a resumed session the agent has no memory of the first request, so it is repeated.
      ...(followUp !== undefined && !resumed ? ["Pedido original desta tarefa:", task.prompt, "", "Nova mensagem do operador, continuando o trabalho ja feito neste diretorio:"] : []),
      followUp ?? task.prompt
    ].join("\n")
  };
}
