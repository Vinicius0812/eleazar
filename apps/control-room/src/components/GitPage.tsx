import { useEffect, useMemo, useState } from "react";
import { GitBranch, History, Files } from "lucide-react";
import type { ControlRoomClient, ExplorerChanges, ExplorerFile, Project, ProjectGitHistory } from "../services/contracts.js";
import { changeLabel, DiffView, projectExplorerSource, type ExplorerSource } from "./FileExplorerPage.js";
import { Select } from "./Select.js";
import { GitActions } from "./GitActions.js";
import "./git-page.css";

export function GitPage({ client, projects, revision }: { client: ControlRoomClient; projects: Project[]; revision: number }) {
  const [projectId, setProjectId] = useState("");
  const [directoryId, setDirectoryId] = useState("");
  const project = projects.find((item) => item.id === projectId)
    ?? projects.find((item) => item.directories.some((folder) => folder.isGitRepository)) ?? projects[0];
  if (!project) return <p className="empty"><a href="#/projects">Cadastre um projeto</a> para consultar seus repositórios.</p>;
  const directory = project.directories.find((item) => item.id === directoryId)
    ?? project.directories.find((item) => item.isGitRepository) ?? project.directories[0];

  return <div className="git-page">
    <div className="git-filters">
      <label>Projeto<Select aria-label="Projeto" value={project.id} searchable
        options={projects.map(({ id, name }) => ({ value: id, label: name }))}
        onChange={(id) => { setProjectId(id); setDirectoryId(""); }} /></label>
      <label>Pasta<Select aria-label="Pasta" value={directory?.id} disabled={!directory}
        options={project.directories.map(({ id, name, path }) => ({ value: id, label: name, description: path }))}
        onChange={setDirectoryId} /></label>
    </div>
    {directory && <code className="git-path">{directory.path}</code>}
    {!directory ? <p className="empty">Este projeto não tem pastas cadastradas.</p>
      : !directory.isGitRepository ? <p className="empty">Esta pasta não é um repositório Git.</p>
      : <Repository key={JSON.stringify([project.id, directory.id, revision])}
          client={client} projectId={project.id} directoryId={directory.id} />}
  </div>;
}

function Repository({ client, projectId, directoryId }: { client: ControlRoomClient; projectId: string; directoryId: string }) {
  const source = useMemo(() => projectExplorerSource(client, projectId), [client, projectId]);
  const [changes, setChanges] = useState<ExplorerChanges | null>();
  const [history, setHistory] = useState<ProjectGitHistory | null>();
  const [selected, setSelected] = useState<string>();
  const [included, setIncluded] = useState<string[]>([]);
  const [locked, setLocked] = useState(false);
  const [reload, setReload] = useState(0);
  const files = [...new Set(changes?.changes.filter(({ path }) => included.includes(path))
    .flatMap(({ path, previousPath }) => previousPath ? [previousPath, path] : [path]))];
  function refresh() {
    setSelected(undefined);
    setIncluded([]);
    setChanges(undefined);
    setHistory(undefined);
    setReload((value) => value + 1);
  }
  useEffect(() => {
    let current = true;
    void source.changes(directoryId).then((value) => { if (current) setChanges(value); },
      () => { if (current) setChanges(null); });
    void client.getProjectGitHistory(projectId, directoryId).then((value) => { if (current) setHistory(value); },
      () => { if (current) setHistory(null); });
    return () => { current = false; };
  }, [client, source, projectId, directoryId, reload]);

  return <>
    <div className="git-branch"><GitBranch size={16} aria-hidden="true" /> Branch
      <code>{history?.branch ?? changes?.root.branch ?? (history === undefined ? "Carregando…" : history ? "Sem branch ativa" : "Indisponível")}</code>
    </div>
    <div className="git-columns">
      <section aria-labelledby="git-files">
        <h2 id="git-files"><Files size={18} /> Alterações locais {changes && <span className="chip">{changes.changes.length}</span>}</h2>
        {Boolean(changes?.changes.length) && <label className="git-select-all">
          <input type="checkbox" disabled={locked} checked={included.length === changes?.changes.length}
            onChange={(event) => setIncluded(event.target.checked ? changes!.changes.map(({ path }) => path) : [])} />
          Selecionar todos ({included.length} de {changes?.changes.length})
        </label>}
        <GitActions client={client} projectId={projectId} directoryId={directoryId} files={files}
          history={history} onLock={setLocked} onRefresh={refresh} />
        {changes === undefined ? <p role="status">Consultando alterações…</p>
          : changes === null ? <p role="alert">Não foi possível consultar as alterações. Tente atualizar.</p>
          : <>
            {changes.warnings.map((warning, index) => <p role="status" key={index}>{warning}</p>)}
            {!changes.changes.length && !changes.warnings.length && <p>Nenhuma alteração local encontrada.</p>}
            {changes.changes.map(({ path, previousPath, kind, additions, deletions }) => <div className="git-file" key={path}>
              <div className="git-file-row">
              <input type="checkbox" aria-label={`Selecionar ${path}`} disabled={locked} checked={included.includes(path)}
                onChange={(event) => setIncluded(event.target.checked ? [...included, path] : included.filter((item) => item !== path))} />
              <button aria-expanded={selected === path} onClick={() => setSelected(selected === path ? undefined : path)}>
                <span><strong>{path}</strong><small>{changeLabel[kind]}{previousPath && " de " + previousPath}</small></span>
                {additions !== null && <code className="git-add">+{additions}</code>}
                {deletions !== null && <code className="git-delete">−{deletions}</code>}
              </button>
              </div>
              {selected === path && <FileDiff source={source} directoryId={directoryId} path={path} />}
            </div>)}
          </>}
      </section>
      <section aria-labelledby="git-history">
        <h2 id="git-history"><History size={18} /> Commits recentes</h2>
        {history === undefined ? <p role="status">Consultando histórico…</p>
          : history === null ? <p role="alert">Não foi possível consultar o histórico. Tente atualizar.</p>
          : !history.commits.length ? <p>Ainda não há commits nesta pasta.</p>
          : <ol>{history.commits.map(({ hash, subject, author, date }) => <li key={hash}>
            <strong>{subject || "Sem título"}</strong>
            <small><code title={hash}>{hash.slice(0, 8)}</code> · {author} · <time dateTime={date}>{new Date(date).toLocaleString("pt-BR")}</time></small>
          </li>)}</ol>}
      </section>
    </div>
  </>;
}

function FileDiff({ source, directoryId, path }: { source: ExplorerSource; directoryId: string; path: string }) {
  const [file, setFile] = useState<ExplorerFile | null>();
  useEffect(() => {
    let current = true;
    void source.file(directoryId, path).then((value) => { if (current) setFile(value); },
      () => { if (current) setFile(null); });
    return () => { current = false; };
  }, [source, directoryId, path]);
  if (file === undefined) return <p role="status">Carregando diff…</p>;
  if (!file) return <p role="alert">Não foi possível abrir o diff. Tente atualizar.</p>;
  if (file.diff === null && !file.binary) return <p>Diff indisponível para este arquivo.</p>;
  return <DiffView diff={file.diff ?? ""} truncated={file.diffTruncated} binary={file.binary} path={path} />;
}
