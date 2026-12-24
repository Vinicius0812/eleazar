import { useEffect, useRef, useState, type ReactNode } from "react";
import type { SuggestionScope } from "./PurposeFields.js";
import type { EditSuggestion, EditSuggestionInput, ExplorerFile, ExplorerSaveInput } from "../services/contracts.js";
import { EditorSuggestion } from "./EditorSuggestion.js";
import "./explorer-editor.css";

interface Draft { content: string; original: string; revision: string | null; }
type CodeEditor = ReturnType<typeof import("./monaco.js").createCodeEditor>;
interface Selection { start: number; end: number; content: string; revision: string; }
// Drafts survive route/file changes in memory only; source code is never copied into browser storage.
const drafts = new Map<string, Draft>();
export function hasDraft(root: string, path: string) { return drafts.has(root + "\0" + path); }
if (typeof window !== "undefined") window.addEventListener("beforeunload", (event) => {
  if (drafts.size) { event.preventDefault(); event.returnValue = ""; }
});

export function ExplorerFileEditor({ file, locked, allowCreate = false, reviewRequired = false, save, onSaved, children, suggest, scope, onDirty }: {
  file: ExplorerFile; locked: boolean; save(input: ExplorerSaveInput): Promise<ExplorerFile>;
  allowCreate?: boolean; reviewRequired?: boolean;
  onSaved(file: ExplorerFile): void; children: ReactNode;
  suggest(input: EditSuggestionInput): Promise<EditSuggestion>;
  scope: SuggestionScope; onDirty(): void;
}) {
  const key = file.root.path + "\0" + file.path;
  const [draft, setDraft] = useState<Draft | null>(() => drafts.get(key) ?? null);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [selection, setSelection] = useState<Selection>();
  const [plain, setPlain] = useState(typeof Worker === "undefined");
  const [ready, setReady] = useState(false);
  const [split, setSplit] = useState(false);
  const textarea = useRef<HTMLTextAreaElement>(null);
  const host = useRef<HTMLDivElement>(null);
  const second = useRef<HTMLDivElement>(null);
  const editor = useRef<CodeEditor | null>(null);
  const editing = draft !== null;
  const actions = useRef({ change, save: submit, suggest: request });
  actions.current = { change, save: submit, suggest: request };

  useEffect(() => {
    if (!draft) return;
    if (plain) { textarea.current?.focus(); return; }
    let current = true;
    void import("./monaco.js").then(({ createCodeEditor }) => {
      if (!current || !host.current) return;
      editor.current = createCodeEditor(host.current, file.path, draft.content, {
        change: (value) => actions.current.change(value),
        save: () => void actions.current.save(),
        suggest: () => actions.current.suggest(),
      });
      setReady(true);
    }).catch(() => { if (current) { setPlain(true); setNotice("Editor avançado indisponível. Use a edição simples."); } });
    return () => { current = false; editor.current?.dispose(); editor.current = null; };
  }, [editing, plain, key]);
  useEffect(() => {
    if (ready && split && second.current) return editor.current?.split(second.current);
  }, [ready, split]);
  useEffect(() => { editor.current?.readOnly(saving); }, [ready, saving, split]);
  useEffect(() => {
    if (selection && (locked || file.revision !== selection.revision)) {
      setSelection(undefined); setError("A versão ou o bloqueio do arquivo mudou. Revise o rascunho antes de tentar novamente.");
    }
  }, [selection, locked, file.revision]);

  function change(content: string) {
    if (!draft) return;
    const next = { ...draft, content };
    const dirty = drafts.has(key);
    setDraft(next); setNotice(""); setSelection(undefined);
    if (content === draft.original) drafts.delete(key); else drafts.set(key, next);
    if (dirty !== drafts.has(key)) onDirty();
  }

  function request() {
    if (!draft || locked || saving || selection) return;
    const range = editor.current?.selection() ?? (textarea.current && { start: textarea.current.selectionStart, end: textarea.current.selectionEnd });
    if (!range || range.start === range.end) { setError("Selecione o trecho que deseja editar com IA."); return; }
    const text = draft.content.slice(range.start, range.end);
    if (text.length > 16000) { setError("Selecione até 16.000 caracteres."); return; }
    if (!draft.revision || file.revision !== draft.revision || !draft.original.includes(text)) {
      setError("O trecho não corresponde à versão salva. Revise e salve suas alterações antes de enviar."); return;
    }
    setError(""); setNotice("");
    setSelection({ ...range, content: draft.content, revision: draft.revision! });
  }

  function accept(replacement: string) {
    if (!draft || !selection || locked || saving || selection.content !== draft.content || selection.revision !== file.revision) return;
    const { start, end } = selection;
    const value = replacement.replaceAll("\r\n", "\n");
    if (editor.current) editor.current.replace(start, end, value);
    else change(draft.content.slice(0, start) + value + draft.content.slice(end));
    setSelection(undefined); setNotice("Sugestão aplicada ao rascunho. Salve para alterar o arquivo.");
  }

  function finish() {
    setSelection(undefined); setDraft(null); setSplit(false); setReady(false); setError("");
  }

  async function submit() {
    if (!draft || saving || locked || selection || (!file.revision && !allowCreate) || file.editUnavailable) return;
    if (reviewRequired && !window.confirm(`${file.exists ? "Autorizar edição" : "Autorizar criação"} de ${file.path} nesta Área?`)) return;
    setSaving(true); setError(""); setNotice("");
    try {
      const saved = await save({ content: draft.content, revision: draft.revision, ...(reviewRequired ? { reviewed: true as const } : {}) });
      if (drafts.get(key) === draft) { drafts.delete(key); onDirty(); }
      finish(); setNotice("Arquivo salvo. Diferenças atualizadas."); onSaved(saved);
    } catch (reason) { setError(reason instanceof Error ? reason.message : "Não foi possível confirmar o salvamento. Seu rascunho foi mantido."); }
    finally { setSaving(false); }
  }
  return <>
    <div className="explorer-edit-actions">
      {!draft ? <button className="secondary" disabled={(!file.revision && !allowCreate) || file.content === null || locked || Boolean(file.editUnavailable)} onClick={() => {
        if ((!file.revision && !allowCreate) || file.content === null) return;
        const content = file.content.replaceAll("\r\n", "\n");
        setDraft({ content, original: content, revision: file.revision }); setError(""); setNotice("");
      }}>{file.exists ? "Editar arquivo" : "Criar arquivo"}</button> : <>
        <button className="primary" disabled={saving || locked || !!selection || (!file.revision && !allowCreate) || Boolean(file.editUnavailable)} onClick={() => void submit()}>{saving ? "Salvando…" : file.exists ? "Salvar" : "Criar arquivo"}</button>
        <button className="secondary" disabled={saving || locked || !!selection || !file.revision || (!plain && !ready)} onClick={request}>Editar com IA</button>
        {ready && <button className="secondary" aria-pressed={split} onClick={() => setSplit(!split)}>{split ? "Unir editor" : "Dividir editor"}</button>}
        <button className="secondary" disabled={saving} onClick={() => { drafts.delete(key); onDirty(); finish(); setNotice("Edição cancelada."); }}>Cancelar edição</button>
        <button className="text-button" onClick={async () => { try { await navigator.clipboard.writeText(draft.content); setNotice("Rascunho copiado."); } catch { editor.current?.selectAll(); textarea.current?.focus(); textarea.current?.select(); setNotice("Rascunho selecionado. Use Ctrl+C para copiar."); } }}>Copiar rascunho</button>
      </>}
      {locked && <p className="explorer-note">Aguarde a rodada do agente terminar para salvar.</p>}
      {file.editUnavailable && <p className="explorer-note">{file.editUnavailable}</p>}
    </div>
    {notice && <p className="explorer-edit-status" role="status">{notice}</p>}
    {error && <p className="error" role="alert">{error}</p>}
    {draft ? <div className="explorer-editor">
      <label htmlFor="explorer-edit-content">Editando {file.path}</label>
      <p id="explorer-edit-hint">UTF-8 · Ctrl+S salvar · Ctrl+I editar seleção com IA{!plain && " · Ctrl+F buscar · Ctrl+H substituir"}. Rascunhos ficam em memória.</p>
      {selection && !locked && selection.revision === file.revision && <EditorSuggestion
        scope={scope} suggest={suggest} close={() => setSelection(undefined)} accept={accept}
        input={{ directoryId: file.root.directoryId, path: file.path, revision: selection.revision, selection: draft.content.slice(selection.start, selection.end) }} />}
      {plain ? <textarea ref={textarea} id="explorer-edit-content" aria-describedby="explorer-edit-hint" spellCheck={false} disabled={saving} value={draft.content}
        onChange={(event) => change(event.target.value)} onKeyDown={(event) => {
          if (!(event.ctrlKey || event.metaKey)) return;
          if (event.key.toLowerCase() === "s") { event.preventDefault(); void submit(); }
          if (event.key.toLowerCase() === "i") { event.preventDefault(); request(); }
        }} /> : <>
          {!ready && <p role="status">Carregando editor…</p>}
          <div className={split ? "edit-panes split" : "edit-panes"}><div ref={host} />{split && <div ref={second} />}</div>
        </>}
    </div> : children}
  </>;
}
