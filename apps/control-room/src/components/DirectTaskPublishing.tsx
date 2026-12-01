import { useEffect, useState } from "react";
import { FileCheck2, FolderGit2, GitBranch, RefreshCw } from "lucide-react";
import type { ControlRoomClient, DirectPublishingDirectory, OutboundActionInput, Task, TaskOutboundAction } from "../services/contracts.js";
import { TaskPublishing } from "./TaskPublishing.js";

export function DirectTaskPublishing({ task, actions, client, busy, locked, onRequest, onDecide }: {
  task: Task; actions: TaskOutboundAction[]; client: ControlRoomClient; busy: boolean; locked: boolean;
  onRequest(input: OutboundActionInput): void;
  onDecide(id: string, decision: "approve" | "reject"): void;
}) {
  const [directory, setDirectory] = useState<DirectPublishingDirectory>();
  const [files, setFiles] = useState<string[]>([]);
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(true);
  const [refresh, setRefresh] = useState(0);
  const pending = actions.find((action) => action.status === "pending" || action.status === "running");
  const revision = actions.map((action) => `${action.id}:${action.status}`).join(",");
  useEffect(() => {
    let active = true;
    setLoading(true); setFiles([]);
    const inspection = client.getDirectPublishing?.(task.id) ?? Promise.reject(new Error("A consulta da pasta principal não está disponível neste host."));
    void inspection.then((items) => { if (active) { const primary = items.find((item) => item.directoryId === task.targetDirectoryId) ?? items[0]; setDirectory(primary); setError(primary ? "" : "A pasta principal da tarefa não está disponível. Atualize o painel e tente novamente."); } })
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
        <div className="task-turn-heading"><FolderGit2 size={18} aria-hidden="true" /><h2>Publicar alterações</h2></div>
        <span className="direct-publication-status">{loading ? "Lendo o Git…" : error || directory?.error ? "Indisponível" : "Direto na pasta"}</span>
      </header>
      <p className="direct-publication-description">A publicação usa a pasta principal já cadastrada nesta tarefa. Marque somente os arquivos que deseja incluir no commit.</p>
      {directory && <dl className="direct-publication-context">
        <div><dt>Pasta da tarefa · {directory.directoryName}</dt><dd><code>{directory.path}</code></dd></div>
        <div><dt><GitBranch size={13} aria-hidden="true" /> Branch atual</dt><dd><code>{directory.branch || "Não disponível"}</code></dd></div>
      </dl>}
      {(error || directory?.error) && <div className="direct-publication-error" role="alert"><strong>Não foi possível consultar a publicação</strong><p>{error || directory?.error}</p></div>}
      <div className="direct-publication-toolbar">
        <p>{loading ? "Consultando a raiz da tarefa…" : directory?.error || error ? "Tente novamente após corrigir o acesso à API ou ao Git." : `${directory?.files.length ?? 0} arquivo(s) alterado(s) · nenhum arquivo é incluído automaticamente.`}</p>
        <button className="secondary" disabled={busy || locked || loading} onClick={() => setRefresh((value) => value + 1)}><RefreshCw size={14} aria-hidden="true" /> {error || directory?.error ? "Tentar novamente" : "Atualizar arquivos"}</button>
      </div>
      {directory && !directory.error && !error && <>
        <fieldset className="direct-publication-files" disabled={busy || locked || Boolean(pending) || loading}><legend><FileCheck2 size={14} aria-hidden="true" /> Arquivos para este commit <span>{files.length} selecionado(s)</span></legend>
          {directory.files.map((file) => <label key={file} className={files.includes(file) ? "is-selected" : undefined}><input type="checkbox" checked={files.includes(file)} onChange={(event) => setFiles((current) => event.target.checked ? [...current, file] : current.filter((item) => item !== file))} /><code>{file}</code></label>)}
          {!directory.files.length && <p className="direct-publication-empty">Tudo em dia. Nenhum arquivo alterado na pasta da tarefa.</p>}
        </fieldset>
        <p className="direct-publication-destination">Push opcional para <code>{directory.remote ?? "origin não configurado"}</code>. O envio exige aprovação separada e o remoto deve estar no pai do commit aprovado.</p>
      </>}
    </section>
    {publishingDirectory && (pending || (!directory?.error && !error)) && <TaskPublishing key={`${publishingDirectory.directoryId}:${publishingDirectory.branch}`} task={{ ...task, branch: publishingDirectory.branch }} actions={visibleActions} busy={busy || loading} locked={locked || Boolean(directory?.error || error)} direct commitDisabled={!files.length} pushDisabled={!visibleActions.some((action) => action.kind === "commit" && action.status === "completed")} pushRemote={publishingDirectory.remote}
      onRequest={(input) => onRequest({ ...input, expectedBranch: publishingDirectory.branch, ...(input.kind === "commit" ? { files } : {}) })} onDecide={onDecide} onRemoveWorktree={() => {}} />}
  </>;
}
