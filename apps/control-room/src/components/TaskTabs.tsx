import { ClipboardCheck, FolderTree, MessageSquare, Send } from "lucide-react";

export type TaskTab = "result" | "conversation" | "files" | "publish";

const tabs: ReadonlyArray<{ id: TaskTab; label: string; icon: typeof MessageSquare }> = [
  { id: "result", label: "Resultado", icon: ClipboardCheck },
  { id: "conversation", label: "Conversa", icon: MessageSquare },
  { id: "files", label: "Arquivos", icon: FolderTree },
  { id: "publish", label: "Entregar", icon: Send },
];

export function taskTabHash(taskId: string, tab: TaskTab): string {
  const base = `#/tasks/${encodeURIComponent(taskId)}`;
  return tab === "result" ? base : `${base}/${tab}`;
}

/** Explicit tabs; the base route opens the useful default for the task's state. */
export function taskTabRoute(hash: string, tab: "conversation" | "publish"): string | null {
  const [section, id, page, ...rest] = (hash.replace(/^#\/?/, "").split("?")[0] ?? "").split("/");
  if (section !== "tasks" || !id || page !== tab || rest.length) return null;
  try { return decodeURIComponent(id); } catch { return null; }
}

/**
 * The three sides of a task: what was said, what changed on disk and what leaves the machine.
 * Each one is its own route, so the browser's back button and links keep working.
 */
export function TaskTabs({ taskId, active, hasResult = false, pendingPublications = 0, changedFiles }: {
  taskId: string;
  active: TaskTab;
  hasResult?: boolean;
  /** Commits, pushes or pull requests waiting for the operator. */
  pendingPublications?: number;
  changedFiles?: number;
}) {
  return (
    <nav className="task-tabs" aria-label="Seções da tarefa">
      {tabs.filter((tab) => tab.id !== "result" || hasResult).map((tab) => {
        const count = tab.id === "publish" ? pendingPublications : tab.id === "files" ? changedFiles ?? 0 : 0;
        return (
          <a key={tab.id} href={taskTabHash(taskId, tab.id)} className={active === tab.id ? "active" : ""} aria-current={active === tab.id ? "page" : undefined}>
            <tab.icon size={15} aria-hidden="true" />
            <span>{tab.label}</span>
            {count > 0 && <b className={`task-tab-count ${tab.id === "publish" ? "attention" : ""}`} aria-label={tab.id === "publish" ? `${count} aguardando aprovação` : `${count} alterado(s)`}>{count}</b>}
          </a>
        );
      })}
    </nav>
  );
}
