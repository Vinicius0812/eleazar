import { useEffect, useRef, useState } from "react";
import type { ControlRoomClient, EditSuggestion, EditSuggestionInput } from "../services/contracts.js";
import { Select } from "./Select.js";

export function EditorSuggestion({ input, providers, suggest, accept, close }: {
  input: Omit<EditSuggestionInput, "instruction" | "provider" | "model">;
  providers: ControlRoomClient["getProviderStatuses"];
  suggest(input: EditSuggestionInput): Promise<EditSuggestion>;
  accept(text: string): void;
  close(): void;
}) {
  const [instruction, setInstruction] = useState("");
  const [provider, setProvider] = useState("");
  const [model, setModel] = useState("");
  const [options, setOptions] = useState([{ value: "", label: "Automático" }]);
  const [loading, setLoading] = useState(false);
  const [answer, setAnswer] = useState<EditSuggestion>();
  const [error, setError] = useState("");
  const [side, setSide] = useState(window.innerWidth >= 1000);
  const active = useRef(false);
  useEffect(() => {
    active.current = true;
    let current = true;
    void providers().then((items) => {
      if (!current) return;
      const eligible = items.filter((item) => item.supportsToolDenial && item.preferences.enabled && item.available && item.authenticated !== false);
      setOptions([{ value: "", label: "Automático" }, ...eligible.map((item) => ({ value: item.provider, label: item.label }))]);
    }).catch(() => { if (current) setError("Lista de provedores indisponível. Use o modo automático."); });
    return () => { active.current = false; current = false; };
  }, [providers]);

  async function submit() {
    if (!instruction.trim() || loading) return;
    setLoading(true); setError("");
    try {
      const result = await suggest({ ...input, instruction: instruction.trim(), ...(provider ? { provider } : {}), ...(model.trim() ? { model: model.trim() } : {}) });
      if (typeof result.replacement !== "string" || result.replacement.length > 32000) throw new Error("Resposta inválida ou muito longa.");
      if (active.current) setAnswer(result);
    } catch (cause) {
      if (active.current) setError(cause instanceof Error ? cause.message : "Não foi possível sugerir uma edição.");
    } finally { if (active.current) setLoading(false); }
  }

  return <div className="edit-suggestion" role="region" aria-label="Editar seleção com IA">
    {answer ? <>
      <strong>Revisar sugestão · {answer.provider}</strong>
      <div className="edit-buttons">
        <button className="secondary" aria-pressed={side} onClick={() => setSide(true)}>Lado a lado</button>
        <button className="secondary" aria-pressed={!side} onClick={() => setSide(false)}>Em linha</button>
        <button className="primary" onClick={() => accept(answer.replacement)}>Aceitar no rascunho</button>
        <button className="secondary" onClick={close}>Rejeitar</button>
      </div>
      <Comparison path={input.path} original={input.selection} replacement={answer.replacement} side={side} />
    </> : <form onSubmit={(event) => { event.preventDefault(); void submit(); }}>
      <p>O provedor recebe apenas o trecho selecionado e a instrução. Revise a sugestão antes de aplicá-la ao rascunho.</p>
      <details><summary>Trecho selecionado ({input.selection.length} caracteres)</summary><pre>{input.selection}</pre></details>
      <label>Instrução<textarea required autoFocus rows={2} maxLength={2000} disabled={loading} value={instruction} onChange={(event) => setInstruction(event.target.value)} /></label>
      <div className="edit-options">
        <label>Provedor<Select aria-label="Provedor" disabled={loading} value={provider} options={options} onChange={(value) => { setProvider(value); setModel(""); }} /></label>
        <label>Modelo (opcional)<input maxLength={160} placeholder="Padrão do provedor" disabled={loading} value={model} onChange={(event) => setModel(event.target.value)} /></label>
      </div>
      <div className="edit-buttons">
        <button className="primary" disabled={loading || !instruction.trim()}>{loading ? "Gerando sugestão…" : "Gerar sugestão"}</button>
        <button className="secondary" type="button" onClick={close}>Cancelar</button>
      </div>
    </form>}
    {error && <p role="alert">{error}</p>}
  </div>;
}

function Comparison({ path, original, replacement, side }: { path: string; original: string; replacement: string; side: boolean }) {
  const host = useRef<HTMLDivElement>(null);
  const [plain, setPlain] = useState(typeof Worker === "undefined");
  useEffect(() => {
    if (plain) return;
    let current = true;
    let dispose: (() => void) | undefined;
    void import("./monaco.js").then(({ createComparison }) => {
      if (current && host.current) dispose = createComparison(host.current, path, original, replacement, side);
    }).catch(() => { if (current) setPlain(true); });
    return () => { current = false; dispose?.(); };
  }, [plain, original, replacement, path, side]);
  return plain ? <div className={side ? "edit-options" : ""}><pre>− {original}</pre><pre>+ {replacement}</pre></div>
    : <div className="edit-comparison" ref={host} />;
}
