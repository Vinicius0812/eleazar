import { useEffect, useState } from "react";
import { FileDiff, FolderTree } from "lucide-react";

import { fileExplorerHash } from "./FileExplorerPage.js";
import type { ControlRoomClient, ExplorerChange, ExplorerRoot, Task } from "../services/contracts.js";

const letter: Record<ExplorerChange["kind"], string> = { added: "A", modified: "M", deleted: "D", renamed: "R", untracked: "U" };
const shown = 8;
type ChangesState = {
  key: string;
  groups: Array<{ root: ExplorerRoot; changes: ExplorerChange[] }>;
  withoutGit: number;
  incomplete: boolean;
};

/** What the task changed so far, as a compact diff summary under the conversation; each file opens in the explorer. */
export function TaskChangesSummary({ client, task, review = false }: { client: ControlRoomClient; task: Task; review?: boolean }) {
  const [state, setState] = useState<ChangesState | null>(null);
  const key = JSON.stringify([task.id, task.status, task.updatedAt]);
  useEffect(() => {
    let alive = true;
    void (async () => {
      try {
        const roots = await client.getTaskFileRoots(task.id);
        const gitRoots = roots.filter((root) => root.isGitRepository);
        const loaded = await Promise.allSettled(gitRoots.map(async (root) => {
          const { changes, warnings } = await client.getTaskChanges(task.id, root.directoryId);
          return { root, changes, warnings };
        }));
        if (alive) setState({
          key,
          groups: loaded.flatMap((item) => item.status === "fulfilled" ? [item.value] : []),
          withoutGit: roots.length - gitRoots.length,
          incomplete: !roots.length || loaded.some((item) => item.status === "rejected" || item.value.warnings.length > 0),
        });
      } catch { if (alive) setState({ key, groups: [], withoutGit: 0, incomplete: true }); }
    })();
    return () => { alive = false; };
    // Re-read when the task moves (a turn ended, a commit was made).
  }, [client, task.id, key]);

  const current = state?.key === key ? state : null;
  const groups = current?.groups ?? [];
  const all = groups.flatMap((group) => group.changes.map((change) => ({ ...change, root: group.root })));
  if (!all.length) {
    if (!review) return null;
    const message = !current ? "Carregando alterações…"
      : current.incomplete ? "Não foi possível conferir todas as alterações."
      : current.withoutGit ? "Não há comparação automática nas pastas sem Git."
      : "Nenhuma alteração detectada nos arquivos do escopo.";
    return <div className="task-changes">
      <p role="status">{message}</p>
      {current && (current.withoutGit > 0 || current.incomplete) && <a className="text-button" href={fileExplorerHash(task.id)}>Abrir arquivos</a>}
    </div>;
  }
  const additions = all.reduce((sum, change) => sum + (change.additions ?? 0), 0);
  const deletions = all.reduce((sum, change) => sum + (change.deletions ?? 0), 0);
  const multiple = groups.filter((group) => group.changes.length).length > 1;
  return (
    <section className="task-changes" aria-labelledby="task-changes-title">
      <div className="task-turn-heading">
        <FileDiff size={16} aria-hidden="true" />
        <h3 id="task-changes-title">{all.length} arquivo{all.length === 1 ? "" : "s"} alterado{all.length === 1 ? "" : "s"}{review ? " no escopo atual" : ""}</h3>
        <span className="task-changes-total"><span className="add">+{additions}</span> <span className="remove">−{deletions}</span></span>
      </div>
      {review && <p>A comparação mostra o estado atual das pastas e pode incluir alterações que já existiam.</p>}
      {review && current?.incomplete && <p role="status">Não foi possível conferir todas as alterações. A lista pode estar incompleta.</p>}
      {review && Boolean(current?.withoutGit) && <p>Pastas sem Git não entram na comparação.</p>}
      <ul className="task-changes-list">
        {all.slice(0, shown).map((change) => (
          <li key={`${change.root.directoryId}:${change.path}`}>
            <a href={fileExplorerHash(task.id, { directoryId: change.root.directoryId, path: change.path })} title="Ver o diff">
              <span className={`change-badge ${change.kind}`}>{letter[change.kind]}</span>
              <code>{multiple ? `${change.root.name}/` : ""}{change.path}</code>
              {change.additions !== null && <span className="task-changes-count"><span className="add">+{change.additions}</span> <span className="remove">−{change.deletions}</span></span>}
            </a>
          </li>
        ))}
      </ul>
      <div className="task-changes-footer">
        {all.length > shown && <small>e mais {all.length - shown}</small>}
        <a className={review ? "primary" : "secondary"} href={fileExplorerHash(task.id, review ? { directoryId: all[0]!.root.directoryId, path: all[0]!.path } : undefined)}><FolderTree size={15} aria-hidden="true" /> {review ? "Revisar alterações" : "Ver todos em Arquivos"}</a>
      </div>
    </section>
  );
}
