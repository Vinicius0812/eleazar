import { createHash } from "node:crypto";
import { lstatSync } from "node:fs";
import { join } from "node:path";
import { runProcess } from "../adapters/process-runner.js";
import type { ControlRoomService } from "../core/control-room-service.js";
import { gitEnvironment } from "../core/git-environment.js";
import { checkedPath, maxPreviewBytes, readEditable, safeSegments } from "./file-explorer.js";
import { ProjectAreas } from "./project-areas.js";

const maxPatchBytes = 120_000;
const fail = (message: string, statusCode = 409) => Object.assign(new Error(message), { statusCode });
const fingerprint = (identity: string) => createHash("sha256").update(identity).digest("hex");

/** Reads one item already recorded in the latest run, never an arbitrary client path. */
export async function areaTaskDiff(service: ControlRoomService, taskId: string, executionId: string, fileId: string) {
  const task = service.getTask(taskId);
  if (!task?.areaId) throw fail("Tarefa de Área não encontrada.", 404);
  const areaId = task.areaId;
  const latest = service.store.listExecutions(task.id)[0];
  if (task.dispatchLease || latest?.id !== executionId || !["completed", "failed"].includes(latest.status)) {
    throw fail("Abra o resultado da rodada mais recente depois que o agente terminar.");
  }
  const file = service.store.listExecutionFiles(executionId).find((entry) => entry.id === fileId);
  if (!file) throw fail("Arquivo não registrado nesta rodada.", 404);
  if (file.kind === "preexisting") throw fail("O arquivo já tinha alterações antes desta rodada.");

  const areas = new ProjectAreas(service);
  const original = areas.executionScope(task.projectId, areaId);
  const directory = service.getProject(task.projectId)?.directories.find((item) => item.id === original.area.directoryId);
  const trees = service.store.listTaskWorktrees(task.id);
  const tree = trees.length === 1 && trees[0]?.directoryId === directory?.id ? trees[0] : undefined;
  if (!directory?.isGitRepository || task.targetDirectoryId !== directory.id || file.directoryId !== directory.id ||
      (task.usesWorktree ? !tree : trees.length > 0)) throw fail("A pasta Git desta tarefa não está mais disponível.");
  const scope = areas.executionScope(task.projectId, areaId, tree?.path);
  const recorded = service.store.listExecutionEvents(executionId).find((event) => event.kind === "area_scope");
  if (recorded?.payload.areaId !== areaId || recorded.payload.identity !== fingerprint(scope.identity)) {
    throw fail("A pasta de execução mudou ou não pôde ser confirmada.");
  }
  const prefix = scope.area.path + "/";
  if (!file.path.startsWith(prefix)) throw fail("Arquivo fora da Área.", 404);
  const path = file.path.slice(prefix.length);
  const parts = safeSegments(path);
  if (!parts.length || parts.join("/") !== path ||
      parts.some((part) => part.startsWith(".") || /\.(?:key|pem|p12|pfx)$/i.test(part) ||
        /^(?:node_modules|dist|build|target|credentials(?:\.json)?|id_rsa|id_ed25519)$/i.test(part))) {
    throw fail("Arquivo indisponível nesta Área.", 404);
  }
  const verifyFile = () => {
    let found = false;
    for (let i = 1; i <= parts.length; i += 1) {
      try {
        const absolute = checkedPath(scope.path, parts.slice(0, i)).absolute;
        const info = lstatSync(absolute);
        if (i < parts.length ? !info.isDirectory() : !info.isFile() || info.nlink !== 1) throw fail("Tipo de arquivo indisponível.");
        if (i === parts.length) found = true;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") break;
        throw fail("O caminho não é um arquivo comum dentro da Área.");
      }
    }
    return found;
  };
  const guard = () => {
    if (areas.executionScope(task.projectId, areaId, tree?.path).identity !== scope.identity ||
      service.getTask(task.id)?.dispatchLease || service.store.listExecutions(task.id)[0]?.id !== executionId) {
      throw fail("A Área ou a rodada mudou. Reabra o resultado para revisar.");
    }
    return verifyFile();
  };
  const gitRoot = tree?.path ?? directory.path;
  const base = tree?.baseCommit ?? "HEAD";
  if (tree && !/^[a-f0-9]{40,64}$/u.test(base)) throw fail("O commit-base da cópia da tarefa não está disponível.");
  const env = gitEnvironment({
    ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^GIT_/i.test(key))),
    GIT_OPTIONAL_LOCKS: "0"
  });
  const git = (args: string[]) => runProcess("git", ["--literal-pathspecs", "-c", "core.quotePath=false", "-c", "core.fsmonitor=false", ...args], {
    cwd: gitRoot, timeoutMs: 8_000, env, maxOutputBytes: 1024 * 1024
  });
  const hasFile = guard();
  const fromBase = await git(["ls-tree", "-z", base, "--", file.path]);
  if (fromBase.exitCode !== 0 || fromBase.timedOut) throw fail("Não foi possível conferir o arquivo no Git.");
  if (fromBase.stdout && !/^100(?:644|755) blob [a-f0-9]+\t/u.test(fromBase.stdout)) throw fail("O Git não registrou um arquivo de texto comum neste caminho.");
  guard();
  let diff = "";
  if (!fromBase.stdout && hasFile && file.kind === "untracked") {
    try {
      const { content } = readEditable(scope.path, parts, { maxBytes: maxPreviewBytes, singleLink: true });
      const lines = content.split(/\r?\n/u);
      if (lines.at(-1) === "") lines.pop();
      if (lines.length) diff = `--- /dev/null\n+++ b/${path}\n@@ -0,0 +1,${lines.length} @@\n${lines.map((line) => "+" + line).join("\n")}`;
    } catch { throw fail("Arquivo novo binário, grande demais ou indisponível para revisar."); }
  } else if (fromBase.stdout || hasFile) {
    const result = await git(["diff", "--no-color", "--no-ext-diff", "--no-textconv", "--no-renames", base, "--", file.path]);
    if (result.exitCode !== 0 || result.timedOut) throw fail("Não foi possível gerar uma comparação limitada a esse arquivo.");
    diff = result.stdout;
  }
  guard();
  return { path, diff: diff.slice(0, maxPatchBytes), truncated: diff.length > maxPatchBytes, base: tree ? "worktree" as const : "head" as const };
}
