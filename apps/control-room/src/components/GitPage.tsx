import { useEffect, useMemo, useState } from "react";
import { GitBranch, History, Files } from "lucide-react";
import type { ControlRoomClient, ExplorerChanges, ExplorerFile, Project, ProjectGitHistory } from "../services/contracts.js";
import { changeLabel, DiffView, projectExplorerSource, type ExplorerSource } from "./FileExplorerPage.js";
import { AreaReviews } from "./CoordinationReview.js";
import { Select } from "./Select.js";
import { GitActions } from "./GitActions.js";
import { useProjectAreas } from "../services/project-areas.js";
import "./git-page.css";

export function gitRoute(hash: string) {
  if (!/^#\/git(?:\?|$)/.test(hash)) return null;
  const query = new URLSearchParams(hash.split("?")[1]);
  return { projectId: query.get("project") ?? "", directoryId: query.get("directory") ?? "", areaId: query.get("area") ?? "" };
}
export function gitHash(projectId: string, directoryId = "", areaId = "") {
  const query = new URLSearchParams({ project: projectId });
  if (directoryId) query.set("directory", directoryId);
  if (areaId) query.set("area", areaId);
  return "#/git?" + query.toString();
}
export function GitPage({ client, projects, revision, location = gitRoute(window.location.hash) }: { client: ControlRoomClient; projects: Project[]; revision: number; location?: ReturnType<typeof gitRoute> }) {
  const projectId = location?.projectId ?? "";
  const directoryId = location?.directoryId ?? "";
  const areaId = location?.areaId ?? "";
  const project = projects.find((item) => item.id === projectId)
    ?? projects.find((item) => item.directories.some((folder) => folder.isGitRepository)) ?? projects[0];
  if (!project) return <p className="empty"><a href="#/projects">Cadastre um projeto</a> para consultar seus repositórios.</p>;
  return <GitProject client={client} projects={projects} project={project} directoryId={directoryId} areaId={areaId} revision={revision} />;
}

function GitProject({ client, projects, project, directoryId, areaId, revision }: { client: ControlRoomClient; projects: Project[]; project: Project; directoryId: string; areaId: string; revision: number }) {
  const areas = useProjectAreas(client, project.id);
  const area = areas?.areas.find((item) => item.id === areaId);
  const directory = area ? project.directories.find((item) => item.id === area.directoryId) : project.directories.find((item) => item.id === directoryId)
    ?? project.directories.find((item) => item.isGitRepository) ?? project.directories[0];

  return <div className="git-page">
    <div className="git-filters">
      <label>Projeto<Select aria-label="Projeto" value={project.id} searchable
        options={projects.map(({ id, name }) => ({ value: id, label: name }))}
        onChange={(id) => { window.location.hash = gitHash(id); }} /></label>
      <label>Pasta<Select aria-label="Pasta" value={directory?.id} disabled={!directory || Boolean(areaId)}
        options={project.directories.map(({ id, name, path }) => ({ value: id, label: name, description: path }))}
        onChange={(id) => { window.location.hash = gitHash(project.id, id); }} /></label>
      <label>Área<Select aria-label="Área do Git" value={areaId} disabled={!areas} searchable={(areas?.areas.length ?? 0) > 8}
        options={[{ value: "", label: "Projeto inteiro" }, ...(areas?.areas ?? []).map((item) => ({ value: item.id, label: item.name, description: item.path }))]}
        onChange={(id) => { const next = areas?.areas.find((item) => item.id === id); window.location.hash = gitHash(project.id, next?.directoryId ?? directory?.id, id); }} /></label>
    </div>
    {area && <p>Área <strong>{area.name}</strong> · caminhos relativos a <code>{area.path}</code> · <a href={`#/projects/${encodeURIComponent(project.id)}/files?area=${encodeURIComponent(area.id)}`}>Abrir arquivos e editor</a></p>}
    {areas?.error && <p role="alert">{areas.error}</p>}
    {areaId && !area ? <p role={areas ? "alert" : "status"}>{areas ? "Área indisponível. Selecione outra Área para abrir o Git." : "Consultando a Área…"}</p>
    : directory && <code className="git-path">{directory.path}{area ? "/" + area.path : ""}</code>}
    {areaId && !area ? null : !directory ? <p className="empty">Este projeto não tem pastas cadastradas.</p>
      : !directory.isGitRepository ? <p className="empty">Esta pasta não é um repositório Git.</p>
      : <Repository key={JSON.stringify([project.id, directory.id, areaId, revision])}
          client={client} projectId={project.id} directoryId={directory.id} areaId={area?.id} />}
    {!areaId && <GoalDeliveries client={client} projectId={project.id} revision={revision} />}
  </div>;
}

/** The work of a goal is in its own worktree, so it never shows among the local changes above. */
function GoalDeliveries({ client, projectId, revision }: { client: ControlRoomClient; projectId: string; revision: number }) {
  const [goals, setGoals] = useState<Array<{ id: string; title: string }>>([]);
  const [failed, setFailed] = useState(false);
  const api = client.goals;
  useEffect(() => {
    if (!api) return;
    let current = true;
    setGoals([]);
    void api.list({ projectId, statuses: ["completed"], limit: 20 }).then(
      (items) => { if (current) { setGoals(items.map(({ id, definition }) => ({ id, title: definition.title }))); setFailed(false); } },
      () => { if (current) setFailed(true); });
    return () => { current = false; };
  }, [api, projectId, revision]);
  if (failed) return <p role="alert">Não foi possível consultar as metas concluídas.</p>;
  if (!goals.length) return null;
  return <section aria-labelledby="git-goals">
    <h2 id="git-goals">Entregas de metas</h2>
    <p>O trabalho de cada meta fica em uma worktree separada. Abra a meta para revisar o diff e aprovar commit ou push.</p>
    <ul>{goals.map(({ id, title }) => <li key={id}><a href={`#/goals/${encodeURIComponent(id)}`}>{title}</a></li>)}</ul>
  </section>;
}

function Repository({ client, projectId, directoryId, areaId }: { client: ControlRoomClient; projectId: string; directoryId: string; areaId?: string | undefined }) {
  const source = useMemo(() => projectExplorerSource(client, projectId, areaId), [client, projectId, areaId]);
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
    void (areaId ? client.getProjectGitHistory(projectId, directoryId, areaId) : client.getProjectGitHistory(projectId, directoryId)).then((value) => { if (current) setHistory(value); },
      () => { if (current) setHistory(null); });
    return () => { current = false; };
  }, [client, source, projectId, directoryId, areaId, reload]);

  return <>
    <div className="git-branch"><GitBranch size={16} aria-hidden="true" /> Branch
      <code>{history?.branch ?? changes?.root.branch ?? (history === undefined ? "Carregando…" : history ? "Sem branch ativa" : "Indisponível")}</code>
    </div>
    {areaId && <AreaReviews key={reload} client={client} projectId={projectId} areaId={areaId} />}
    <div className="git-columns">
      <section aria-labelledby="git-files">
        <h2 id="git-files"><Files size={18} /> Alterações locais {changes && <span className="chip">{changes.changes.length}</span>}</h2>
        {Boolean(changes?.changes.length) && <label className="git-select-all">
          <input type="checkbox" disabled={locked} checked={included.length === changes?.changes.length}
            onChange={(event) => setIncluded(event.target.checked ? changes!.changes.map(({ path }) => path) : [])} />
          Selecionar todos ({included.length} de {changes?.changes.length})
        </label>}
        <GitActions client={client} projectId={projectId} directoryId={directoryId} areaId={areaId} files={files}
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
        {areaId && <AreaPullRequest client={client} projectId={projectId} directoryId={directoryId} areaId={areaId} />}
      </section>
    </div>
  </>;
}

function AreaPullRequest({ client, projectId, directoryId, areaId }: { client: ControlRoomClient; projectId: string; directoryId: string; areaId: string }) {
  const [result, setResult] = useState<Awaited<ReturnType<NonNullable<ControlRoomClient["getProjectAreaPullRequest"]>>>>();
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  return <div className="git-area-pr"><p>O pull request pertence à branch inteira e pode incluir arquivos fora desta Área.</p>
    <button type="button" className="secondary" disabled={busy || !client.getProjectAreaPullRequest} onClick={() => {
      if (!client.getProjectAreaPullRequest) return;
      setBusy(true); setError("");
      void client.getProjectAreaPullRequest(projectId, directoryId, areaId).then(setResult,
        (reason: unknown) => setError(reason instanceof Error ? reason.message : "Não foi possível consultar o pull request.")).finally(() => setBusy(false));
    }}>{busy ? "Consultando…" : "Consultar PR da branch"}</button>
    {error && <p role="alert">{error}</p>}
    {result && (result.pullRequest ? <p>PR #{result.pullRequest.number} · {result.pullRequest.state} · <a href={result.pullRequest.url} target="_blank" rel="noreferrer">Abrir no navegador</a></p>
      : <p>Nenhum PR encontrado para a branch <code>{result.branch}</code>.</p>)}
  </div>;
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
