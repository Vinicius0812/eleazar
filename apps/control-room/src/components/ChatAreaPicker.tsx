import { PathPicker } from "./PathPicker.js";
import { useEffect, useRef, useState } from "react";
import { FolderLock, Lock, Plus, X } from "lucide-react";
import { Select } from "./Select.js";
import type { ControlRoomClient, Project, ProjectArea } from "../services/contracts.js";
import "./chat-areas.css";

export function ChatAreaPicker({ client, project, areas, areaId, locked, disabled, loading, error, onChange, onCreated, onRetry }: {
  client: ControlRoomClient; project: Project; areas: ProjectArea[]; areaId: string | null;
  locked: boolean; disabled: boolean; loading: boolean; error: string;
  onChange(id: string | null): void; onCreated(area: ProjectArea): void; onRetry(): void;
}) {
  const [open, setOpen] = useState(false);
  const [name, setName] = useState("");
  const [path, setPath] = useState("");
  const [directoryId, setDirectoryId] = useState(project.directories[0]?.id ?? "");
  const [saving, setSaving] = useState(false);
  const [problem, setProblem] = useState("");
  const mounted = useRef(false);
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);
  useEffect(() => { if (locked) setOpen(false); }, [locked]);
  const current = areas.find((area) => area.id === areaId);

  const root = project.directories.find(item => item.id === directoryId)?.path ?? "";
  const prefix = root.replace(/[\\/]+$/, "") + (root.includes("\\") ? "\\" : "/");
  const absolute = /^(?:[a-z]:[\\/]|[\\/])/i.test(path);
  async function create() {
    if (saving || disabled || locked || !client.createProjectArea || !name.trim() || !path.trim() || !directoryId) return;
    setSaving(true);
    setProblem("");
    try {
      const result = await client.createProjectArea(project.id, { name: name.trim(), path: root && path.startsWith(prefix) ? path.slice(prefix.length).replaceAll("\\", "/") : path.trim(), directoryId });
      if (!mounted.current) return;
      if (result.projectId !== project.id) throw new Error("O servidor devolveu uma Área de outro projeto.");
      onCreated(result);
      setOpen(false); setName(""); setPath("");
    } catch (cause) { if (mounted.current) setProblem(cause instanceof Error ? cause.message : "Não foi possível criar a Área."); }
    finally { if (mounted.current) setSaving(false); }
  }
  return <div className="chat-area">
    {locked ? areaId && <span className="chat-area-lock" title={current?.path ?? "O escopo fica fixo nesta conversa."}>
      <FolderLock size={14} aria-hidden="true" />{current?.name ?? "Área vinculada"}<Lock size={12} aria-hidden="true" />
    </span> : <>
      <Select size="compact" variant="chip" aria-label="Área da conversa" className="chat-area-picker"
        disabled={disabled || loading || saving || Boolean(error)} value={areaId ?? ""} onChange={(value) => onChange(value || null)}
        options={[{ value: "", label: "Projeto inteiro", description: "Sem limite adicional de pasta" },
          ...(areaId && !current ? [{ value: areaId, label: "Área indisponível" }] : []),
          ...areas.map((area) => ({ value: area.id, label: area.name, description: area.path }))]} />
      {client.createProjectArea && <button type="button" className="text-button chat-area-add" disabled={disabled || saving || Boolean(error)}
        onClick={() => { setOpen(!open); setProblem(""); }} aria-expanded={open}>
        <Plus size={14} aria-hidden="true" /> Nova área
      </button>}
    </>}
    {error && <button type="button" className="text-button" onClick={onRetry}>Recarregar áreas</button>}
    {open && !locked && <fieldset className="chat-area-editor" disabled={disabled || saving}
      onKeyDown={(event) => { if (event.key === "Escape") { event.stopPropagation(); setOpen(false); }
        if (event.key === "Enter" && (event.target as HTMLElement).tagName === "INPUT") { event.preventDefault(); event.stopPropagation(); void create(); } }}>
      <legend>Nova área</legend>
      <p>Escolha uma subpasta existente. O Claude fica limitado a ela quando trabalhar nessa Área.</p>
      {project.directories.length > 1 && <label>Pasta cadastrada
        <Select value={directoryId} onChange={setDirectoryId} options={project.directories.map((directory) => ({ value: directory.id, label: directory.name }))} />
      </label>}
      <label>Nome da área<input autoFocus value={name} maxLength={80} placeholder="Ex.: Interface" onChange={(event) => setName(event.target.value)} /></label>
      <PathPicker label="Subpasta" mode="folder" pickPath={client.pickPath} value={path} initial={absolute ? path : prefix + path} placeholder="Ex.: apps/control-room" onChange={setPath} />
      {problem && <p role="alert">{problem}</p>}
      <div className="chat-card-actions">
        <button type="button" className="text-button" onClick={() => setOpen(false)}><X size={14} aria-hidden="true" /> Cancelar</button>
        <button type="button" className="secondary" disabled={!name.trim() || !path.trim() || !directoryId} onClick={() => void create()}>{saving ? "Salvando…" : "Criar e selecionar"}</button>
      </div>
    </fieldset>}
  </div>;
}
