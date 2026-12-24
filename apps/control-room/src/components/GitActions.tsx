import { useEffect, useRef, useState } from "react";
import type { ControlRoomClient, GitPreview, GitPreviewInput, ProjectGitHistory } from "../services/contracts.js";
import { CommitAssistant } from "./CommitAssistant.js";

export function GitActions({ client, projectId, directoryId, areaId, history, files, onLock, onRefresh }: {
  client: ControlRoomClient; projectId: string; directoryId: string; areaId?: string | undefined;
  history: ProjectGitHistory | null | undefined; files: string[];
  onLock(locked: boolean): void; onRefresh(): void;
}) {
  const [mode, setMode] = useState<"commit" | "both" | "push">();
  const [preview, setPreview] = useState<GitPreview>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [result, setResult] = useState("");
  const mounted = useRef(false);
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);

  function start(action: "commit" | "both" | "push") {
    onLock(true);
    setMode(action);
    setResult("");
    setError("");
    if (action === "push") void review({ kind: "push" });
  }

  function close() {
    setMode(undefined);
    setPreview(undefined);
    setError("");
    onLock(false);
  }

  async function review(input: GitPreviewInput) {
    setBusy(true);
    setError("");
    try {
      const next = await (areaId ? client.previewProjectGit(projectId, { directoryId, ...input }, areaId)
        : client.previewProjectGit(projectId, { directoryId, ...input }));
      if (!mounted.current) return;
      if (next.kind !== input.kind) throw new Error("A operação recebida não corresponde à solicitada.");
      setPreview(next);
    } catch (cause) {
      if (!mounted.current) return;
      if (input.kind === "push") close();
      setError(cause instanceof Error ? cause.message : "Falha ao preparar a revisão.");
    } finally {
      if (mounted.current) setBusy(false);
    }
  }

  async function confirm() {
    if (!preview || busy) return;
    setBusy(true);
    setError("");
    try {
      const response = await (areaId ? client.confirmProjectGit(projectId, { directoryId, id: preview.id }, areaId)
        : client.confirmProjectGit(projectId, { directoryId, id: preview.id }));
      if (!mounted.current) return;
      setResult(response.result);
      setPreview(undefined);
      onRefresh();
      if (mode === "both" && preview.kind === "commit") {
        setMode("push");
        await review({ kind: "push" });
      } else close();
    } catch (cause) {
      if (!mounted.current) return;
      if (preview.kind === "push") close();
      else setPreview(undefined);
      setError(cause instanceof Error ? cause.message : "Falha na confirmação. Atualize a pasta antes de tentar novamente.");
    } finally {
      if (mounted.current) setBusy(false);
    }
  }

  const unavailable = !history?.branch || !history.commits.length;
  return <div className="git-actions">
    {result && <p role="status">{result}</p>}
    {!mode && <>
      {history && !history.commits.length && <p>Crie o primeiro commit localmente e atualize a pasta para habilitar as ações.</p>}
      {areaId && <p>Commit usa apenas os arquivos selecionados desta Área. Push envia commits inteiros da branch e pode incluir conteúdo externo à Área; a prévia verifica e bloqueia quando isso ocorrer. A consulta de PR mostra a branch inteira.</p>}
      <div className="permission-options">
        <button className="primary" disabled={unavailable || !files.length} onClick={() => start("commit")}>Commit</button>
        <button className="secondary" disabled={unavailable} onClick={() => start("push")}>Push</button>
        <button className="secondary" disabled={unavailable || !files.length} onClick={() => start("both")}>Commit e push</button>
      </div>
    </>}
    {(mode === "commit" || mode === "both") && <fieldset disabled={busy} hidden={Boolean(preview)}>
      {mode === "both" && <p>Após o commit, você poderá revisar e confirmar o push separadamente.</p>}
      <CommitAssistant branch={history?.branch ?? ""} disabled={busy} explicitSuggestion
        scope={{ client, projectId, directoryId }}
        onSuggest={(context, choice) => areaId ? client.suggestProjectCommit(projectId, { directoryId, files, ...choice, ...(context ? { context } : {}) }, areaId)
          : client.suggestProjectCommit(projectId, { directoryId, files, ...choice, ...(context ? { context } : {}) })}
        submitLabel="Revisar commit" onReview={(message) => void review({ ...message, files })} onCancel={close} />
    </fieldset>}
    {preview && <div className="git-review">
      <h3>{preview.kind === "commit" ? "Revisar commit" : "Revisar push"}</h3>
      <div>Branch <code>{preview.branch}</code></div>
      <div>HEAD <code>{preview.head}</code></div>
      {preview.kind === "commit" ? <>
        <strong>Arquivos do commit</strong>
        <ul>{preview.files.map((path) => <li key={path}><code>{path}</code></li>)}</ul>
        <strong>Mensagem</strong>
        <pre>{preview.title}{preview.body && "\n\n" + preview.body}</pre>
      </> : <>
        <div>Remoto <code>{preview.remote}</code></div>
        <strong>{preview.commits} {preview.commits === 1 ? "commit será enviado" : "commits serão enviados"}</strong>
        {preview.newBranch && !areaId && <p>O push criará a branch <code>{preview.branch}</code> no remoto.</p>}
        {areaId && <p role="alert">Este push publica commits inteiros da branch. Confira o remoto e os commits acima; a prévia bloqueia commits com arquivos externos à Área. Um PR, se existir, também pertence à branch inteira.</p>}
      </>}
      <div className="permission-options">
        <button className="primary" disabled={busy} onClick={() => void confirm()}>Confirmar {preview.kind}</button>
        {preview.kind === "commit" && <button className="secondary" disabled={busy} onClick={() => setPreview(undefined)}>Editar mensagem</button>}
        <button className="secondary" disabled={busy} onClick={close}>Cancelar</button>
      </div>
    </div>}
    {busy && <p role="status">{preview ? "Executando " + preview.kind + "…" : "Preparando revisão…"}</p>}
    {error && <p role="alert">{error}</p>}
  </div>;
}
