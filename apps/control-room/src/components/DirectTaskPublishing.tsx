import { useEffect, useState } from "react";
import { FolderGit2, GitBranch, RefreshCw } from "lucide-react";
import type { ControlRoomClient, DirectPublishingDirectory, OutboundActionInput, Task, TaskOutboundAction } from "../services/contracts.js";
import { TaskPublishing } from "./TaskPublishing.js";

export function DirectTaskPublishing({ task, actions, client, busy, locked, onRequest, onDecide }: {
  task: Task; actions: TaskOutboundAction[]; client: ControlRoomClient; busy: boolean; locked: boolean;
  onRequest(input: OutboundActionInput): void;
  onDecide(id: string, decision: "approve" | "reject"): void;
}) {
  const [directory, setDirectory] = useState<DirectPublishingDirectory>();
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(true);
  const [refresh, setRefresh] = useState(0);
  const pending = actions.find((action) => action.status === "pending" || action.status === "running");
  const revision = actions.map((action) => `${action.id}:${action.status}`).join(",");
  useEffect(() => {
    let active = true;
    setLoading(true);
    const inspection = client.getDirectPublishing?.(task.id) ?? Promise.reject(new Error("A consulta da pasta principal não está disponível neste host."));
    void inspection.then((items) => {
      if (!active) return;
      const primary = items.find((item) => item.directoryId === task.targetDirectoryId) ?? items[0];
      if (primary && !primary.error) setDirectory(primary);
      setError(primary ? primary.error ?? "" : "A pasta principal da tarefa não está disponível. Atualize o painel e tente novamente.");
    })
      .catch((cause: unknown) => { if (active) setError(cause instanceof Error ? cause.message : String(cause)); })
      .finally(() => { if (active) setLoading(false); });
    return () => { active = false; };
  }, [task.id, revision, refresh, client]);
  const pendingTarget = pending?.targets[0];
  const publishingDirectory = pendingTarget ?? directory;
  const visibleActions = pending ? actions : actions.filter((action) => action.targets.some((target) => target.directoryId === directory?.directoryId && target.branch === directory?.branch));
  return <>
    <section className="task-turn direct-publication" aria-label="Arquivos para commit direto" aria-busy={loading}>
      <header className="direct-publication-header">
        <div className="task-turn-heading"><FolderGit2 size={18} aria-hidden="true" /><h2>Arquivos da entrega</h2></div>
        <span className="direct-publication-status">{loading ? "Lendo o Git…" : error ? "Indisponível" : "Na própria pasta"}</span>
      </header>
      <p className="direct-publication-description">A entrega usa a pasta principal cadastrada nesta tarefa. Desmarque os arquivos que deseja excluir do commit.</p>
      {directory && <dl className="direct-publication-context">
        <div><dt>Pasta da tarefa · {directory.directoryName}</dt><dd><code>{directory.path}</code></dd></div>
        <div><dt><GitBranch size={13} aria-hidden="true" /> Branch atual</dt><dd><code>{directory.branch || "Não disponível"}</code></dd></div>
      </dl>}
      {error && <div className="direct-publication-error" role="alert"><strong>Não foi possível consultar a entrega</strong><p>{error}</p></div>}
      <div className="direct-publication-toolbar">
        {loading && <p>Consultando a raiz da tarefa…</p>}
        <button className="secondary" disabled={busy || locked || loading} onClick={() => setRefresh((value) => value + 1)}><RefreshCw size={14} aria-hidden="true" /> {error ? "Tentar novamente" : "Atualizar arquivos"}</button>
      </div>
      {directory && !error && <p className="direct-publication-destination">Envio opcional para <code>{directory.remote ?? "origin não configurado"}</code>, depois do commit; o remoto precisa estar no commit anterior a ele.</p>}
    </section>
    {publishingDirectory && <TaskPublishing key={`${publishingDirectory.directoryId}:${publishingDirectory.branch}`} task={{ ...task, branch: publishingDirectory.branch }} actions={visibleActions} busy={busy || loading} locked={locked || Boolean(error)} direct
      files={directory ? [directory] : []} pushDisabled={!visibleActions.some((action) => action.kind === "commit" && action.status === "completed")} pushRemote={publishingDirectory.remote}
      {...(client.suggestCommit ? { suggestionClient: client, onSuggest: (choice) => client.suggestCommit(task.id, choice) } : {})}
      onRequest={(input) => onRequest({ ...input, expectedBranch: publishingDirectory.branch })} onDecide={onDecide} onRemoveWorktree={() => {}} />}
  </>;
}
