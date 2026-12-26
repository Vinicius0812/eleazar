import { useMemo, useState, type ReactNode } from "react";
import { BookOpen, FolderTree, ListTodo, MessageSquare, Pin, Plus, TerminalSquare } from "lucide-react";

import { AgentGlyph } from "./AgentGlyph.js";
import { AreaMaintenance } from "./AreaMaintenance.js";
import { ProjectIcon } from "./ProjectIcon.js";
import { ProjectBriefEditor } from "./ProjectBrief.js";
import { ProjectMemoryReview } from "./ProjectMemory.js";
import { FileExplorerPage, projectExplorerSource, type FileExplorerLocation } from "./FileExplorerPage.js";
import { Select } from "./Select.js";
import { useProjectAreas } from "../services/project-areas.js";
import { pinnedFirst, relativeTime, type BoardCard } from "../services/board.js";
import type { ControlRoomClient, Project } from "../services/contracts.js";

export type ProjectSection = "tasks" | "chat" | "brief" | "files" | "terminal";

/**
 * `#/projects/:id`, `#/projects/:id/chat[/:conversationId]`, `#/projects/:id/files?directory=…&path=…`
 * `#/projects/:id/brief` or `#/projects/:id/terminal`.
 */
export function projectRoute(hash: string): ({ projectId: string; section: ProjectSection; conversationId?: string } & FileExplorerLocation) | null {
  const [route, query = ""] = hash.replace(/^#\/?/, "").split("?");
  const [page, id, section, ...rest] = (route ?? "").split("/");
  if (page !== "projects" || !id) return null;
  if (section !== undefined && section !== "files" && section !== "terminal" && section !== "chat" && section !== "brief") return null;
  if (rest.length > (section === "chat" ? 1 : 0)) return null;
  try {
    const params = new URLSearchParams(query);
    const directoryId = params.get("directory"); const path = params.get("path"); const areaId = params.get("area");
    return { projectId: decodeURIComponent(id), section: section ?? "tasks", ...(rest[0] ? { conversationId: decodeURIComponent(rest[0]) } : {}),
      ...(directoryId ? { directoryId } : {}), ...(path ? { path } : {}), ...(areaId ? { areaId } : {}) };
  } catch { return null; }
}

export function projectHash(projectId: string, section: ProjectSection = "tasks", location: FileExplorerLocation = {}): string {
  const base = `#/projects/${encodeURIComponent(projectId)}${section === "tasks" ? "" : `/${section}`}`;
  const params = new URLSearchParams();
  if (section === "files" && location.directoryId) params.set("directory", location.directoryId);
  if (section === "files" && location.path) params.set("path", location.path);
  if ((section === "files" || section === "chat") && location.areaId) params.set("area", location.areaId);
  const query = params.toString();
  return query ? `${base}?${query}` : base;
}

const sections: ReadonlyArray<{ id: ProjectSection; label: string; icon: typeof ListTodo }> = [
  { id: "tasks", label: "Tarefas", icon: ListTodo },
  { id: "chat", label: "Chat", icon: MessageSquare },
  { id: "brief", label: "Memória", icon: BookOpen },
  { id: "files", label: "Arquivos", icon: FolderTree },
  { id: "terminal", label: "Terminal", icon: TerminalSquare },
];

/** One project: its folders, its tasks, a file explorer over its folders and a terminal in them. */
export function ProjectPage({ client, project, cards, section, location, statusLabel, actions, terminal, chat, taskActions, settings }: {
  /** Content of the Chat section: a chat with this project pinned in its context. */
  chat?: ReactNode;
  /** Project settings shown under the heading, such as where agents work. */
  settings?: ReactNode;
  client: ControlRoomClient;
  project: Project;
  /** The project's tasks, already placed on the board. */
  cards: BoardCard[];
  section: ProjectSection;
  location: FileExplorerLocation;
  statusLabel(card: BoardCard): string;
  /** Buttons next to the heading (edit, new task). */
  actions?: ReactNode;
  /** Content of the Terminal section. */
  terminal?: ReactNode;
  /** Pin and delete controls for one task row. */
  taskActions?(card: BoardCard): ReactNode;
}) {
  const [areaVersion, setAreaVersion] = useState(0);
  const areas = useProjectAreas(client, project.id, areaVersion);
  const area = areas?.areas.find((item) => item.id === location.areaId);
  const source = useMemo(() => projectExplorerSource(client, project.id, area?.id), [client, project.id, area?.id]);
  const active = pinnedFirst(cards.filter((card) => card.place !== "archive"));
  const archived = cards.filter((card) => card.place === "archive");
  return (
    <section className="project-page" aria-labelledby="project-title">
      <header className="project-page-heading">
        <ProjectIcon client={client} projectId={project.id} size={26} />
        <div>
          <span className="eyebrow">PROJETO</span>
          <h1 id="project-title" tabIndex={-1}>{project.name}</h1>
          <ul className="project-page-directories" aria-label={`Diretórios de ${project.name}`}>
            {project.directories.map((directory) => (
              <li key={directory.id} title={directory.path}><strong>{directory.name}</strong> <code>{directory.path}</code>{directory.isGitRepository && <span className="chip">Git</span>}</li>
            ))}
          </ul>
          <dl className="project-page-facts">
            <div><dt>Tarefas em aberto</dt><dd>{active.filter((card) => card.task.status !== "completed").length}</dd></div>
            <div><dt>Concluídas</dt><dd>{cards.filter((card) => card.task.status === "completed").length}</dd></div>
            <div><dt>Arquivadas</dt><dd>{archived.length}</dd></div>
          </dl>
          {settings && <div className="project-page-settings">{settings}</div>}
        </div>
        <div className="heading-actions">{actions}</div>
      </header>
      <nav className="task-tabs" aria-label="Seções do projeto">
        {sections.map((item) => (
          <a key={item.id} href={projectHash(project.id, item.id, location)} className={section === item.id ? "active" : ""} aria-current={section === item.id ? "page" : undefined}>
            <item.icon size={15} aria-hidden="true" /> <span>{item.label}</span>
            {item.id === "tasks" && active.length > 0 && <b className="task-tab-count">{active.length}</b>}
          </a>
        ))}
      </nav>

      {section === "tasks" && (
        <div className="project-task-list">
          {!cards.length && <div className="empty">Nenhuma tarefa neste projeto ainda. <a className="text-button" href="#/tasks/new"><Plus size={14} aria-hidden="true" /> Nova tarefa</a></div>}
          {[...active, ...archived].map((card) => (
            <article key={card.task.id} className={`project-task-row ${card.place === "archive" ? "archived" : ""}`}>
              <span className={`lane-dot lane-${card.place}`} aria-hidden="true" />
              <AgentGlyph provider={card.run?.provider} />
              <a className="project-task-title" href={`#/tasks/${encodeURIComponent(card.task.id)}`}>{card.task.pinnedAt && <Pin size={13} aria-label="Fixada" className="pin-mark" />}{card.task.title}</a>
              <span className="project-task-fact">{card.fact}</span>
              <span className={`status ${card.task.status}`}>{statusLabel(card)}</span>
              <time dateTime={card.at} title={new Date(card.at).toLocaleString("pt-BR")}>{relativeTime(card.at)}</time>
              <span className="project-task-actions">{taskActions?.(card)}</span>
            </article>
          ))}
        </div>
      )}
      {section === "files" && <>
        <div className="git-filters"><label>Escopo dos arquivos<Select aria-label="Área dos arquivos" value={location.areaId ?? ""}
          disabled={!areas} options={[{ value: "", label: "Projeto inteiro" }, ...(areas?.areas ?? []).map((item) => ({ value: item.id, label: item.name, description: item.path }))]}
          onChange={(id) => { window.location.hash = projectHash(project.id, "files", id ? { areaId: id } : {}); }} /></label>
          {area && <><span>Área · <code>{area.path}</code></span><a className="text-button" href={`#/git?project=${encodeURIComponent(project.id)}&area=${encodeURIComponent(area.id)}`}>Abrir Central Git desta Área</a></>}</div>
        <AreaMaintenance key={`${project.id}:areas`} client={client} project={project} onChanged={() => setAreaVersion((value) => value + 1)} />
        {areas?.error && <p role="alert">{areas.error}</p>}
        {location.areaId && areas && !area ? <p role="alert">Área indisponível. Selecione outra Área para abrir os arquivos.</p>
          : (!location.areaId || area) && <FileExplorerPage key={`${project.id}:${area?.id ?? "project"}`} client={client} task={undefined} project={project} embedded source={source}
            initial={{ taskId: project.id, ...location, ...(area ? { directoryId: area.directoryId } : {}) }} onBack={() => undefined}
            hashFor={(next) => projectHash(project.id, "files", { ...next, ...(area ? { areaId: area.id } : {}) })} />}
      </>}
      {section === "terminal" && terminal}
      {section === "chat" && chat}
      {section === "brief" && <>
        <ProjectBriefEditor key={project.id} client={client} projectId={project.id} tasks={cards.map(({ task }) => task)} />
        <ProjectMemoryReview key={`${project.id}:memories`} client={client} projectId={project.id} areas={areas?.areas ?? []} />
      </>}
    </section>
  );
}
