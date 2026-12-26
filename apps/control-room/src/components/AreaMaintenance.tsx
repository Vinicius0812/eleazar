import { useEffect, useState } from "react";

import { Select } from "./Select.js";
import type { ControlRoomClient, Project, ProjectAreaStatus } from "../services/contracts.js";
import "./area-maintenance.css";

const stateLabel: Record<ProjectAreaStatus["state"], string> = { active: "Disponível", unavailable: "Pasta indisponível", archived: "Arquivada" };

/** Lists the project's Areas and lets the operator link an unavailable one to its folder again, or set one aside. */
export function AreaMaintenance({ client, project, onChanged }: { client: ControlRoomClient; project: Project; onChanged(): void }) {
  const [items, setItems] = useState<ProjectAreaStatus[]>([]);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [open, setOpen] = useState(false);
  const [version, setVersion] = useState(0);
  useEffect(() => {
    if (!client.listProjectAreaStatus) return;
    let current = true;
    void client.listProjectAreaStatus(project.id).then((areas) => {
      if (!current) return;
      setItems(areas);
      // Something needs the operator; after that, only they close it.
      if (areas.some((area) => area.state === "unavailable")) setOpen(true);
    },
      () => { if (current) setError("Não foi possível consultar a situação das Áreas."); });
    return () => { current = false; };
  }, [client, project.id, version]);
  if (!items.length) return error ? <p role="alert">{error}</p> : null;

  async function change(operation: () => Promise<unknown>) {
    setBusy(true); setError("");
    try { await operation(); setVersion((value) => value + 1); onChanged(); }
    catch (cause) { setError(cause instanceof Error ? cause.message : "Não foi possível atualizar a Área."); }
    finally { setBusy(false); }
  }
  const unavailable = items.filter((item) => item.state === "unavailable").length;
  return <details className="area-maintenance" open={open} onToggle={(event) => setOpen(event.currentTarget.open)}>
    <summary>Gerenciar Áreas{unavailable ? ` · ${unavailable} indisponível(is)` : ""}</summary>
    <p>Religar confirma em qual pasta a Área trabalha. Arquivar tira a Área das opções. As duas ações preservam tarefas, conversas e memórias.</p>
    <ul aria-label={`Áreas de ${project.name}`}>
      {items.map((item) => <AreaRow key={`${item.id}:${item.state}:${item.path}`} project={project} item={item} busy={busy}
        {...(client.relinkProjectArea ? { onRelink: (input: { path: string; directoryId: string }) => void change(() => client.relinkProjectArea!({ projectId: project.id, areaId: item.id }, input)) } : {})}
        {...(client.archiveProjectArea ? { onArchive: () => void change(() => client.archiveProjectArea!({ projectId: project.id, areaId: item.id })) } : {})} />)}
    </ul>
    {error && <p role="alert">{error}</p>}
  </details>;
}

function AreaRow({ project, item, busy, onRelink, onArchive }: {
  project: Project; item: ProjectAreaStatus; busy: boolean; onRelink?(input: { path: string; directoryId: string }): void; onArchive?(): void;
}) {
  const registered = project.directories.some((directory) => directory.id === item.directoryId);
  const [path, setPath] = useState(item.path);
  const [directoryId, setDirectoryId] = useState(registered ? item.directoryId : project.directories[0]?.id ?? "");
  return <li>
    <strong>{item.name}</strong> <code>{item.path}</code> <span>{stateLabel[item.state]}</span>
    {item.state !== "active" && onRelink && <>
      {!registered && <Select aria-label={`Pasta cadastrada de ${item.name}`} value={directoryId} onChange={setDirectoryId}
        options={project.directories.map((directory) => ({ value: directory.id, label: directory.name }))} />}
      <input aria-label={`Subpasta de ${item.name}`} value={path} onChange={(event) => setPath(event.target.value)} />
      <button type="button" className="secondary" disabled={busy || !path.trim() || !directoryId} aria-label={`Religar ${item.name}`}
        onClick={() => onRelink({ path: path.trim().replaceAll("\\", "/"), directoryId })}>Religar</button>
    </>}
    {item.state !== "archived" && onArchive && <button type="button" className="text-button" disabled={busy} aria-label={`Arquivar ${item.name}`} onClick={onArchive}>Arquivar</button>}
  </li>;
}
