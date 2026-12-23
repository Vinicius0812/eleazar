import { useEffect, useState } from "react";
import { AgentMarkdown } from "./AgentMarkdown.js";
import { DiffView } from "./FileExplorerPage.js";
import { Select } from "./Select.js";
import { AutonomySummary } from "./AutonomySummary.js";
import { useAutonomy } from "../services/autonomy.js";
import type { AreaFileDiff, ControlRoomClient, ExecutionDetail, ExecutionFileChange, ProjectArea, ProviderStatus, Run, Task } from "../services/contracts.js";

export function ChatAreaTask({ client, task, run, area, providers = [], reload }: {
  client: ControlRoomClient; task: Task; run: Run | undefined; area: ProjectArea; providers?: ProviderStatus[]; reload(): void;
}) {
  const [expanded, setExpanded] = useState(false);
  const [loaded, setLoaded] = useState<{ id: string; detail: ExecutionDetail }>();
  const [loadError, setLoadError] = useState("");
  const [actionError, setActionError] = useState("");
  const [working, setWorking] = useState(false);
  const [message, setMessage] = useState("");
  const [provider, setProvider] = useState("");
  const autonomy = useAutonomy(client, task.projectId, area.id);
  const policy = autonomy?.data?.effective;
  const policyLoading = Boolean(client.getAutonomy) && !autonomy;
  const choices = providers.filter((item) => !policyLoading && item.areaExecution && (!policy || item.supportsAutonomy) && item.transport === "acp"
    && item.roles.implementer && item.preferences.enabled && item.available && item.authenticated !== false);
  const chosen = provider || (choices.some((item) => item.provider === run?.provider) ? run?.provider ?? "" : "");
  const id = run?.id;
  const status = run?.status;
  useEffect(() => {
    if (!expanded || !id) return;
    let live = true;
    setLoadError("");
    void client.getExecutionDetail(id).then((detail) => {
      if (live && detail.task.id === task.id && detail.task.areaId === area.id && detail.execution.id === id) setLoaded({ id, detail });
    }).catch((error) => { if (live) setLoadError(error instanceof Error ? error.message : "Não foi possível carregar o resultado."); });
    return () => { live = false; };
  }, [client, id, status, task.id, area.id, expanded]);

  async function act(operation: () => Promise<unknown>, clear = false) {
    if (working) return;
    setWorking(true); setActionError("");
    try { await operation(); if (clear) setMessage(""); reload(); }
    catch (error) { setActionError(error instanceof Error ? error.message : "Não foi possível continuar a tarefa."); }
    finally { setWorking(false); }
  }

  const detail = loaded?.id === id ? loaded?.detail : undefined;
  const files = detail?.files.filter(({ path }) => path.startsWith(area.path + "/")) ?? [];
  return <div className="chat-area-result">
    <AutonomySummary policy={policy} error={autonomy?.error} />
    {id && <details open={expanded} onToggle={(event) => setExpanded(event.currentTarget.open)}>
      <summary>Arquivos e resultado</summary>
      {loadError ? <p role="alert">{loadError}</p> : !detail ? <p>Carregando resultado…</p> : <>
        {detail.execution.output && <AgentMarkdown>{detail.execution.output}</AgentMarkdown>}
        {detail.execution.summary && !detail.execution.output && <p>{detail.execution.summary}</p>}
        {files.length && id && (status === "completed" || status === "failed")
          ? <AreaReviewFiles key={id} client={client} taskId={task.id} executionId={id} area={area} files={files} />
          : <p>Nenhuma alteração em arquivo registrada pelo Git nesta Área.</p>}
      </>}
    </details>}
    {task.status === "queued" && <><label>Provedor da execução<Select aria-label="Provedor da tarefa na Área" value={chosen} disabled={working}
      onChange={setProvider} options={[{ value: "", label: "Escolha um provedor" }, ...choices.map((item) => ({ value: item.provider, label: item.label }))]} /></label>
      {policyLoading ? <p role="status">Consultando permissões da Área…</p>
        : !choices.length && <p role="alert">Nenhum provedor disponível garante as permissões desta Área.</p>}
      <button type="button" className="secondary" disabled={working || !chosen} onClick={() => void act(() => client.executeTask(task.id, chosen))}>Executar nesta Área</button></>}
    {task.status === "failed" && <button type="button" className="secondary" disabled={working} onClick={() => void act(() => client.resumeTask(task.id))}>Tentar de novo nesta Área</button>}
    {(task.status === "completed" || task.status === "failed") && <div className="chat-area-followup">
      <textarea value={message} onChange={(event) => setMessage(event.target.value)} aria-label="Instrução para continuar a tarefa" rows={2} placeholder="O que mais o agente precisa fazer nesta Área?" />
      <button type="button" className="secondary" disabled={working || !message.trim()} onClick={() => void act(() => client.sendTaskMessage(task.id, message.trim()), true)}>Continuar nesta Área</button>
    </div>}
    {run?.status === "running" && <button type="button" className="secondary" disabled={working} onClick={() => void act(() => client.cancelExecution(run.id))}>Parar tarefa</button>}
    {actionError && <p role="alert">{actionError}</p>}
  </div>;
}

/** Keep one file open at a time, and discard the preview when a new round begins. */
function AreaReviewFiles({ client, taskId, executionId, area, files }: {
  client: ControlRoomClient; taskId: string; executionId: string; area: ProjectArea; files: ExecutionFileChange[];
}) {
  const [selected, setSelected] = useState<string | null>(null);
  const [answer, setAnswer] = useState<{ id: string; diff?: AreaFileDiff; error?: string }>();
  const file = files.find((item) => item.id === selected);
  useEffect(() => {
    if (!file || !client.getAreaFileDiff) return;
    let current = true;
    void client.getAreaFileDiff(taskId, executionId, file.id).then((diff) => {
      if (current) setAnswer({ id: file.id, diff });
    }).catch((error) => {
      if (current) setAnswer({ id: file.id, error: error instanceof Error ? error.message : "Não foi possível revisar esse arquivo." });
    });
    return () => { current = false; };
  }, [client, taskId, executionId, file]);

  const result = answer?.id === selected ? answer : undefined;
  return <>
    <ul aria-label="Arquivos registrados nesta Área">{files.map((item) => {
      const name = item.path.slice(area.path.length + 1);
      return <li key={item.id}>{item.kind === "preexisting" || !client.getAreaFileDiff
        ? <>{name}{item.kind === "preexisting" ? " (alteração anterior)" : ""}</>
        : <button type="button" className="text-button" aria-expanded={selected === item.id} onClick={() => {
          setAnswer(undefined);
          setSelected(selected === item.id ? null : item.id);
        }}>Revisar: {name}</button>}</li>;
    })}</ul>
    {file && <div className="chat-area-diff">
      {!result ? <p role="status">Carregando as alterações…</p> : result.diff ? <>
        <p className="chat-composer-hint">{result.diff.base === "worktree" ? "Comparação com o início da cópia da tarefa." : "Comparação com o HEAD atual da pasta."}</p>
        <DiffView diff={result.diff.diff} truncated={result.diff.truncated} binary={false} path={result.diff.path} />
      </> : <p role="alert">{result.error}</p>}
    </div>}
  </>;
}
