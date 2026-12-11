import { useEffect, useId, useRef, useState, type KeyboardEvent } from "react";
import { ArrowLeft, AtSign, Bot, FileText, Folder, ImagePlus, Plus, Sparkles, X } from "lucide-react";
import type { ChatReference } from "../services/chat-reference-types.js";
import type { AgentProfile, ControlRoomClient, Project, ProjectArea, Skill } from "../services/contracts.js";

import "./chat-references.css";

type Kind = ChatReference["kind"];
interface Choice { reference: ChatReference; detail?: string; browse?: boolean }
const limit = 12;
const categories: { kind: Kind; label: string; Icon: typeof Folder }[] = [
  { kind: "file", label: "Arquivos", Icon: FileText },
  { kind: "folder", label: "Pastas", Icon: Folder },
  { kind: "skill", label: "Skills", Icon: Sparkles },
  { kind: "profile", label: "Perfis de agente", Icon: Bot },
];
const labels: Record<Kind, string> = { file: "Arquivo", folder: "Pasta", skill: "Skill", profile: "Perfil de agente" };

/** The unfinished @ token around the current cursor, not emails or ordinary mid-word text. */
export function chatMention(text: string, cursor: number): { start: number; end: number; query: string } | null {
  const before = text.slice(0, cursor);
  const match = /(?:^|\s)@([^\s@]*)$/u.exec(before);
  if (!match || /^\S/u.test(text.slice(cursor))) return null;
  return { start: cursor - match[1]!.length - 1, end: cursor, query: match[1]! };
}

export function chatReferenceLabel(reference: ChatReference): string {
  return reference.label ?? ("path" in reference ? reference.path || "Pasta do projeto" : labels[reference.kind]);
}

function keyOf(reference: ChatReference) {
  return "path" in reference ? JSON.stringify([reference.kind, reference.projectId, reference.directoryId, reference.areaId, reference.path]) : JSON.stringify([reference.kind, reference.id]);
}

export function ChatReferenceChips({ value, onChange }: { value: readonly ChatReference[]; onChange(next: ChatReference[]): void }) {
  return value.length > 0 && <ul className="chat-reference-chips" aria-label="Referências selecionadas">
    {value.map((reference) => <li key={keyOf(reference)}>
      <span title={chatReferenceLabel(reference)}>{labels[reference.kind]}: {chatReferenceLabel(reference)}</span>
      <button type="button" aria-label={`Remover referência ${chatReferenceLabel(reference)}`} onClick={() => onChange(value.filter((item) => keyOf(item) !== keyOf(reference)))}>
        <X size={14} aria-hidden="true" />
      </button>
    </li>)}
  </ul>;
}

interface Props {
  client: ControlRoomClient;
  project: Project | null;
  area?: ProjectArea | undefined;
  value: readonly ChatReference[];
  onChange(next: ChatReference[]): void;
  /** null means the textarea has no active @ token. */
  query: string | null;
  onMentionDismiss(selected: boolean): void;
  onAttachImage?(): void;
  separateChips?: boolean;
}

export function ChatReferences({ client, project, area, value, onChange, query, onMentionDismiss, onAttachImage, separateChips }: Props) {
  const id = useId();
  const plus = useRef<HTMLButtonElement>(null);
  const search = useRef<HTMLInputElement>(null);
  const [manual, setManual] = useState(false);
  const [term, setTerm] = useState("");
  const [kind, setKind] = useState<Kind | null>(null);
  const [location, setLocation] = useState<{ projectId: string; directoryId: string; path: string } | null>(null);
  const [skills, setSkills] = useState<Skill[]>([]);
  const [profiles, setProfiles] = useState<AgentProfile[]>([]);
  const [catalogLoading, setCatalogLoading] = useState(false);
  const [catalogError, setCatalogError] = useState(false);
  const [files, setFiles] = useState<Choice[]>([]);
  const [filesLoading, setFilesLoading] = useState(false);
  const [filesError, setFilesError] = useState(false);
  const open = manual || query !== null;
  const selectionLimit = area ? 8 : limit;
  const filter = (manual ? term : query ?? "").trim().toLocaleLowerCase("pt-BR").slice(0, 160);
  const current = location?.projectId === project?.id ? location : null;

  useEffect(() => {
    if (!open || area) return;
    let active = true;
    setCatalogLoading(true);
    setCatalogError(false);
    void Promise.allSettled([client.listSkills(), client.listAgents()]).then(([skillResult, profileResult]) => {
      if (!active) return;
      setSkills(skillResult.status === "fulfilled" ? skillResult.value : []);
      setProfiles(profileResult.status === "fulfilled" ? profileResult.value : []);
      setCatalogError(skillResult.status === "rejected" || profileResult.status === "rejected");
      setCatalogLoading(false);
    });
    return () => { active = false; };
  }, [client, open, area]);

  useEffect(() => {
    setFiles([]);
    setFilesError(false);
    setFilesLoading(false);
    if (!open || !project || kind === "skill" || kind === "profile" || (!area && !filter && !current && kind !== "file")) return;
    let active = true;
    setFilesLoading(true);
    const timer = window.setTimeout(() => {
      if (area) {
        const listing = client.listAreaFiles?.({ projectId: area.projectId, areaId: area.id }, current?.path ?? "", filter.slice(0, 150) || undefined);
        if (!listing) { setFilesError(true); setFilesLoading(false); return; }
        void listing.then((response) => {
          if (!active) return;
          setFiles(response.entries.map((entry) => ({
            reference: { ...entry, projectId: area.projectId, directoryId: area.directoryId, areaId: area.id }, browse: entry.kind === "folder"
          })));
        }).catch(() => { if (active) setFilesError(true); }).finally(() => { if (active) setFilesLoading(false); });
        return;
      }
      const dirs = current ? project.directories.filter((item) => item.id === current.directoryId) : project.directories.slice(0, 12);
      function row(dir: (typeof dirs)[number], path: string, entryKind: "file" | "folder"): Choice {
        return { reference: { kind: entryKind, projectId: project!.id, directoryId: dir.id, path, label: path ? `${dir.name}/${path}` : dir.name }, browse: entryKind === "folder" };
      }
      const pending = dirs.map(async (dir) => {
        if (!filter || kind === "folder") {
          const listing = await client.listProjectFiles(project.id, dir.id, current?.path ?? "");
          return listing.entries
            .filter((entry) => entry.change !== "deleted" && (entry.type === "file" || entry.type === "directory"))
            .filter((entry) => !filter || entry.name.toLocaleLowerCase("pt-BR").includes(filter))
            .map((entry) => row(dir, entry.path, entry.type === "directory" ? "folder" : "file"));
        }
        const response = await client.searchProjectFiles(project.id, dir.id, filter);
        const paths = current?.path ? response.paths.filter((path) => path.startsWith(`${current.path}/`)) : response.paths;
        return paths.map((path) => row(dir, path, "file"));
      });
      void Promise.allSettled(pending).then((results) => {
        if (!active) return;
        setFiles(results.flatMap((result) => result.status === "fulfilled" ? result.value : []));
        setFilesError(results.some((result) => result.status === "rejected"));
        setFilesLoading(false);
      });
    }, filter ? 180 : 0);
    return () => { active = false; window.clearTimeout(timer); };
  }, [client, current, filter, kind, open, project, area]);

  useEffect(() => { if (manual) search.current?.focus(); }, [manual]);

  function close(selected = false) {
    setManual(false);
    setTerm("");
    setKind(null);
    setLocation(null);
    if (query !== null) onMentionDismiss(selected);
    else plus.current?.focus();
  }

  function attach(reference: ChatReference) {
    if (value.some((item) => keyOf(item) === keyOf(reference) || (item.kind === "profile" && reference.kind === "profile")) || value.length >= selectionLimit) return;
    onChange([...value, reference]);
    close(true);
  }

  function browse(reference: ChatReference) {
    if (reference.kind !== "folder") return;
    if (query !== null) onMentionDismiss(false);
    setManual(true);
    setTerm("");
    setLocation({ projectId: reference.projectId, directoryId: reference.directoryId, path: reference.path });
  }

  function keyboard(event: KeyboardEvent<HTMLElement>) {
    if (!open) return;
    if (event.key === "Escape") { event.preventDefault(); event.stopPropagation(); close(); }
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      const options = Array.from(event.currentTarget.querySelectorAll<HTMLButtonElement>("[data-chat-reference-result]:not(:disabled)"));
      if (!options.length) return;
      event.preventDefault();
      const selected = options.findIndex((option) => option === document.activeElement);
      const next = selected < 0 ? event.key === "ArrowDown" ? 0 : options.length - 1
        : (selected + (event.key === "ArrowDown" ? 1 : -1) + options.length) % options.length;
      options[next]?.focus();
    }
  }

  const matches = (name: string, detail = "") => `${name} ${detail}`.toLocaleLowerCase("pt-BR").includes(filter);
  const roots: Choice[] = current || !project || area ? [] : project.directories
    .filter((dir) => matches(dir.name))
    .map((dir) => ({ reference: { kind: "folder", projectId: project.id, directoryId: dir.id, path: "", label: dir.name }, detail: "Pasta cadastrada", browse: true }));
  const catalogChoices: Choice[] = [
    ...skills.filter((skill) => matches(skill.name, skill.description)).map((skill): Choice => ({ reference: { kind: "skill", id: skill.id, label: skill.name }, detail: skill.description })),
    ...profiles.filter((profile) => matches(profile.name, profile.role)).map((profile): Choice => ({ reference: { kind: "profile", id: profile.id, label: profile.name }, detail: profile.role })),
  ];
  const choices = [...roots, ...files, ...(current || area ? [] : catalogChoices)]
    .filter(({ reference }) => !kind || reference.kind === kind || (kind === "file" && reference.kind === "folder"))
    .slice(0, 24);

  return (
    <div className="chat-references" onKeyDown={keyboard}>
      <button ref={plus} type="button" className="secondary chat-reference-add" aria-label={onAttachImage ? "Adicionar ao chat" : "Adicionar referência"}
        aria-controls={id} aria-expanded={open} onClick={() => open ? close() : setManual(true)}>
        <Plus size={16} aria-hidden="true" />
      </button>
      {!separateChips && <ChatReferenceChips value={value} onChange={onChange} />}
      {open && <section id={id} className="chat-reference-picker" aria-label="Seletor de referências">
        {manual && onAttachImage && <button data-chat-reference-result type="button" className="text-button"
          onClick={() => { close(); onAttachImage(); }}><ImagePlus size={14} aria-hidden="true" /> Anexar imagem</button>}
        {manual && <input ref={search} type="search" aria-label="Buscar referências" placeholder="Buscar referências" value={term} onChange={(event) => setTerm(event.target.value)} />}
        {!manual && <strong><AtSign size={14} aria-hidden="true" /> Referências</strong>}
        <div className="chat-reference-kinds" aria-label="Tipos de referência">
          {categories.filter(({ kind: category }) => !area || category === "file" || category === "folder").map(({ kind: category, label, Icon }) => <button key={category} type="button" className="text-button" aria-pressed={kind === category}
            onClick={() => { setKind((previous) => previous === category ? null : category); setLocation(null); }}>
            <Icon size={14} aria-hidden="true" /> {label}
          </button>)}
        </div>
        {current && <button type="button" className="text-button" onClick={() => {
          const parent = current.path.split("/").slice(0, -1).join("/");
          setLocation(current.path ? { ...current, path: parent } : null);
        }}><ArrowLeft size={14} aria-hidden="true" /> Voltar da pasta</button>}
        {!project && (!kind || kind === "file" || kind === "folder") && <p>Para referenciar arquivos ou pastas, escolha um projeto para a conversa.</p>}
        {value.length >= selectionLimit && <p role="status">Limite de {selectionLimit} referências por mensagem.</p>}
        {filesLoading || catalogLoading ? <p role="status">Buscando referências…</p> : !choices.length && <p>Nenhuma referência encontrada.</p>}
        {(filesError || catalogError) && <p role="status">Parte das referências não pôde ser carregada.</p>}
        <ul className="chat-reference-results">
          {choices.map(({ reference, detail, browse: folder }) => {
            const label = chatReferenceLabel(reference);
            const hint = `${labels[reference.kind]}${detail ? ` · ${detail}` : ""}`;
            const added = value.some((item) => keyOf(item) === keyOf(reference));
            const anotherProfile = reference.kind === "profile" && value.some((item) => item.kind === "profile");
            const select = !(kind === "file" && reference.kind === "folder");
            return <li key={keyOf(reference)}>
              {select ? <button data-chat-reference-result type="button" className="chat-reference-choice" disabled={added || anotherProfile || value.length >= selectionLimit}
                onClick={() => attach(reference)} title={label}><span>{label}</span><small>{added ? "Já selecionada" : anotherProfile ? "Remova o perfil selecionado para trocar" : hint}</small></button>
                : <span className="chat-reference-choice" title={label}>{label}</span>}
              {folder && <button data-chat-reference-result type="button" className="text-button" aria-label={`Explorar pasta ${label}`} onClick={() => browse(reference)}>Explorar</button>}
            </li>;
          })}
        </ul>
        <p>{area ? "Mostrando só o que está dentro desta Área." : "Referências indicam o contexto. Não enviam o conteúdo das pastas nem trocam o provedor."}</p>
      </section>}
    </div>
  );
}
