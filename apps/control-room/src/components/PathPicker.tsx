import { useId, useState, type ComponentProps } from "react";
import type { ControlRoomClient } from "../services/contracts.js";

type Props = Omit<ComponentProps<"input">, "value" | "onChange"> & {
  pickPath?: ControlRoomClient["pickPath"];
  mode: "file" | "folder";
  label: string;
  value: string;
  onChange(value: string): void;
  initial?: string;
  dialogTitle?: string;
  extensions?: string[];
};

export function PathPicker({ pickPath, mode, label, value, onChange, initial = value,
  dialogTitle = mode === "folder" ? "Selecionar pasta" : "Abrir arquivo", extensions, ...input }: Props) {
  const id = useId();
  const [pending, setPending] = useState(false);
  const [error, setError] = useState("");

  async function browse() {
    setPending(true);
    setError("");
    try {
      if (!pickPath) throw new Error();
      const path = await pickPath({ mode, title: dialogTitle, initial, ...(extensions && { extensions }) });
      if (path === null) return;
      if (input.maxLength && path.length > input.maxLength) {
        setError(`O caminho ultrapassa o limite de ${input.maxLength} caracteres.`);
      } else onChange(path);
    } catch {
      setError("Não foi possível abrir o seletor. Digite ou cole o caminho.");
    } finally {
      setPending(false);
    }
  }

  return <div style={{ minWidth: 0 }}>
    <label htmlFor={id}>{label}</label>
    <div style={{ display: "flex", gap: 6 }}>
      <input {...input} id={id} style={{ minWidth: 0, flex: 1 }} value={value} readOnly={pending || input.readOnly}
        onChange={event => { setError(""); onChange(event.target.value); }} />
      {!input.readOnly && <button className="secondary" type="button" aria-label={`Procurar — ${label}`}
        disabled={pending || input.disabled} onClick={browse}>Procurar…</button>}
    </div>
    {error && <span role="alert">{error}</span>}
  </div>;
}
