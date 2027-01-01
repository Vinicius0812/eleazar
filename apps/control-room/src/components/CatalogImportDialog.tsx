import { useEffect, useRef, useState, type ChangeEvent } from "react";
import { FileArchive, FolderOpen, Info, RefreshCw } from "lucide-react";

import type { AgentProfile, CatalogConflictChoice, CatalogImportChange, CatalogImportItem, CatalogImportPreview, CatalogImportReview, CatalogImportSource, CatalogImportStatus, ControlRoomClient, Skill } from "../services/contracts.js";
import { agentsUsing, namesOf, skillNamed } from "../services/skill-usage.js";

const statusLabel: Record<CatalogImportStatus, string> = { new: "Nova", same: "Igual", conflict: "Conflito" };
const choiceLabel: Record<CatalogConflictChoice, string> = { skip: "Ignorar", replace: "Substituir", duplicate: "Duplicar" };
const choices = Object.keys(choiceLabel) as CatalogConflictChoice[];
const fieldLabel: Record<CatalogImportChange["field"], string> = {
  name: "Nome", description: "Descrição", content: "Conteúdo", role: "Função", instructions: "Instruções permanentes", skills: "Skills vinculadas", provider: "Provedor preferido", model: "Modelo",
};
const lineSign = { same: "  ", removed: "− ", added: "+ ", gap: "⋯ " } as const;
const sameName = (a: string, b: string) => a.trim().toLocaleLowerCase() === b.trim().toLocaleLowerCase();
const maxTextBytes = 2 * 1024 * 1024;
const maxZipBytes = 25 * 1024 * 1024;

/** FileReader works in every browser (and in tests), unlike Blob.text in older engines. */
function readAs(file: File, kind: "text" | "buffer"): Promise<string | ArrayBuffer> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result ?? "");
    reader.onerror = () => reject(reader.error ?? new Error(`Nao foi possivel ler ${file.name}.`));
    if (kind === "text") reader.readAsText(file, "utf-8"); else reader.readAsArrayBuffer(file);
  });
}

/** Reads what the operator attached: a .zip as base64, or the .md and .json files of a folder as text. */
export async function readCatalogFiles(files: readonly File[]): Promise<CatalogImportSource> {
  const zip = files.find((file) => file.name.toLowerCase().endsWith(".zip"));
  if (zip) {
    if (files.length > 1) throw new Error("Anexe um .zip sozinho, ou então a pasta e os arquivos sem o .zip.");
    if (zip.size > maxZipBytes) throw new Error("O .zip passa de 25 MB.");
    const bytes = new Uint8Array(await readAs(zip, "buffer") as ArrayBuffer);
    let binary = "";
    for (let index = 0; index < bytes.length; index += 0x8000) binary += String.fromCharCode(...bytes.subarray(index, index + 0x8000));
    return { zipBase64: btoa(binary) };
  }
  const wanted = files.filter((file) => /\.(md|json)$/i.test(file.name));
  if (!wanted.length) throw new Error("Nenhum SKILL.md ou .json de agente nos arquivos escolhidos.");
  const oversized = wanted.find((file) => file.size > maxTextBytes);
  if (oversized) throw new Error(`${oversized.name} passa de 2 MB.`);
  return { files: await Promise.all(wanted.map(async (file) => ({ path: (file as File & { webkitRelativePath?: string }).webkitRelativePath || file.name, text: await readAs(file, "text") as string }))) };
}

/** Current against imported (or original, when undoing), as plain text: the signs tell the lines apart without the color. */
export function Changes({ name, changes, target = "importado" }: { name: string; changes: CatalogImportChange[]; target?: "importado" | "original" }) {
  return (
    <details className="catalog-diff">
      <summary>Ver diferenças de {name}</summary>
      <p className="catalog-import-hint">− atual · + {target}</p>
      {changes.map(({ field, lines, redacted }) => (
        <div key={field}>
          <strong>{fieldLabel[field]}</strong>
          {redacted && <p className="catalog-import-warning">Trechos que parecem segredos foram omitidos aqui.{lines.length ? "" : " A diferença está neles."}</p>}
          {!redacted && !lines.length && <p className="catalog-import-hint">Só muda a quebra de linha.</p>}
          {lines.length > 0 && <pre tabIndex={0} role="region" aria-label={`${fieldLabel[field]} de ${name}: atual e ${target}`}>
            {lines.map((line, index) => <span key={index} className={`diff-${line.kind}`}>{lineSign[line.kind]}{line.text}{"\n"}</span>)}
          </pre>}
        </div>
      ))}
    </details>
  );
}

/**
 * Import in three steps: the expected format comes first, then the operator attaches a folder,
 * files or a .zip, compares what would change and decides each conflict, or all of them at once.
 */
export function CatalogImportDialog({ client, skills, agents, busy, failed, onCancel, onReview, onImport }: {
  client: ControlRoomClient;
  skills: Skill[];
  /** Null when the links between agents and skills could not be read. */
  agents: AgentProfile[] | null;
  busy: boolean;
  /** The last attempt was refused or failed: only a new preview allows another one. */
  failed: boolean;
  onCancel(): void;
  /** A new preview is about to be read. */
  onReview(): void;
  /** Without a review when the host is older and only takes one choice for the whole import. */
  onImport(source: CatalogImportSource, conflicts: CatalogConflictChoice, review?: CatalogImportReview): void;
}) {
  const [acknowledged, setAcknowledged] = useState(false);
  const [source, setSource] = useState<CatalogImportSource | null>(null);
  const [preview, setPreview] = useState<CatalogImportPreview | null>(null);
  const [conflicts, setConflicts] = useState<CatalogConflictChoice>("skip");
  /** Only what differs from the choice for all. */
  const [decisions, setDecisions] = useState<Record<string, CatalogConflictChoice>>({});
  const [error, setError] = useState("");
  const [reading, setReading] = useState(false);
  const list = useRef<HTMLUListElement>(null);
  const focusList = useRef(false);
  // The button that asked for the new preview is gone by then.
  useEffect(() => { if (preview && focusList.current) { focusList.current = false; list.current?.focus(); } }, [preview]);
  const folderInput = useRef<HTMLInputElement>(null);
  const filesInput = useRef<HTMLInputElement>(null);

  async function attach(event: ChangeEvent<HTMLInputElement>) {
    const files = [...(event.target.files ?? [])];
    event.target.value = "";
    if (files.length) await review(() => readCatalogFiles(files));
  }

  async function review(read: () => Promise<CatalogImportSource>) {
    // The decisions were made for the previous comparison; the new one starts from the choice that changes nothing.
    setError(""); setReading(true); setPreview(null); setConflicts("skip"); setDecisions({});
    onReview();
    try {
      const next = await read();
      setSource(next);
      setPreview(await client.previewCatalogImport(next));
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "Não foi possível ler os arquivos.");
    } finally { setReading(false); }
  }

  const items = preview ? [...preview.skills.map((item) => ({ ...item, kind: "Skill" })), ...preview.agents.map((item) => ({ ...item, kind: "Agente" }))] : [];
  const usersOf = (name: string) => { const current = skillNamed(name, skills); return current && agents ? agentsUsing(current.id, agents) : []; };
  const choiceOf = (item: CatalogImportItem) => (item.id && decisions[item.id]) || conflicts;
  const actionOf = (item: CatalogImportItem) => item.status === "new" ? "add" : item.status === "same" ? "skip" : choiceOf(item);
  /** By item id, chosen as the import does (see chosenCopies in src/core/catalog-bundle.ts). */
  const copies = new Map<string, string>();
  const groups: CatalogImportItem[][] = preview ? [preview.skills, preview.agents] : [];
  for (const group of groups) {
    const used: string[] = [];
    for (const item of group) {
      if (!item.id || actionOf(item) !== "duplicate") continue;
      const name = item.duplicateNames?.find((candidate) => !used.some((other) => sameName(other, candidate)));
      if (name) { used.push(name); copies.set(item.id, name); }
    }
  }
  const copyName = (item: CatalogImportItem) => (item.id && copies.get(item.id)) || item.duplicateName || `${item.name} (importada)`;
  const replacedSkills = preview?.skills.filter((item) => actionOf(item) === "replace") ?? [];
  const affected = (agents ?? []).filter((agent) => replacedSkills.some((item) => usersOf(item.name).includes(agent)));
  const conflictItems = items.filter((item) => item.status === "conflict");
  const ownDecisions = Object.keys(decisions).length;
  const changes = items.filter((item) => actionOf(item) !== "skip").length;
  /** The skill each imported agent will really use: the copy, when both are kept. */
  const linksOf = (names: string[], missing: string[]) => names.filter((name) => !missing.includes(name)).map((name) => {
    const imported = preview?.skills.find((item) => sameName(item.name, name));
    return imported && actionOf(imported) === "duplicate" ? copyName(imported) : name;
  });
  const count = (group: CatalogImportItem[]) => (["add", "replace", "duplicate", "skip"] as const).map((action) => group.filter((item) => actionOf(item) === action).length);
  const totals = (label: string, group: CatalogImportItem[]) => {
    const [added, replaced, duplicated, kept] = count(group);
    return `${label}: ${added} a criar, ${replaced} a substituir, ${duplicated} a duplicar, ${kept} sem mudança.`;
  };
  function decide(id: string, choice: CatalogConflictChoice) {
    setDecisions(({ [id]: _previous, ...others }) => choice === conflicts ? others : { ...others, [id]: choice });
  }
  function confirm() {
    if (!source || !preview) return;
    if (!preview.revision) { onImport(source, conflicts); return; }
    onImport(source, conflicts, { revision: preview.revision, decisions });
  }

  if (!acknowledged) {
    return (
      <div className="catalog-import">
        <div className="catalog-import-notice" role="note">
          <strong><Info size={15} aria-hidden="true" /> Antes de anexar: formato esperado</strong>
          <p>Anexe uma pasta, arquivos soltos ou um <code>.zip</code> (como o que o botão Exportar gera). O Eleazar lê apenas:</p>
          <ul>
            <li><code>skills/&lt;nome&gt;/SKILL.md</code>: uma skill por pasta. O cabeçalho opcional entre <code>---</code> aceita <code>name</code>, <code>description</code> e <code>origin</code>; sem <code>name</code>, vale o nome da pasta. Uma pasta de skills do Claude ou do Codex funciona como está.</li>
            <li><code>agents/&lt;nome&gt;.json</code>: <code>{"{"} "name", "role", "instructions", "skills": ["nomes das skills"], "provider", "model" {"}"}</code>.</li>
          </ul>
          <p>Outros arquivos (scripts, imagens) são ignorados e nada é executado. Antes de gravar, você vê o que entraria e decide o que fazer com nomes que já existem.</p>
        </div>
        <div className="form-actions">
          <button type="button" className="secondary" onClick={onCancel}>Cancelar</button>
          <button type="button" className="primary" onClick={() => setAcknowledged(true)}>Entendi, escolher arquivos</button>
        </div>
      </div>
    );
  }

  return (
    <div className="catalog-import">
      <div className="catalog-import-pickers">
        <button type="button" className="secondary" disabled={reading || busy} onClick={() => folderInput.current?.click()}><FolderOpen size={15} aria-hidden="true" /> Escolher pasta</button>
        <button type="button" className="secondary" disabled={reading || busy} onClick={() => filesInput.current?.click()}><FileArchive size={15} aria-hidden="true" /> Escolher arquivos ou .zip</button>
        {/* The folder picker is a browser extension of the file input, so React does not know its attribute. */}
        <input ref={folderInput} type="file" hidden multiple aria-label="Pasta do catálogo" onChange={(event) => void attach(event)} {...{ webkitdirectory: "", directory: "" }} />
        <input ref={filesInput} type="file" hidden multiple accept=".zip,.md,.json" aria-label="Arquivos ou .zip do catálogo" onChange={(event) => void attach(event)} />
      </div>
      {reading && <p className="catalog-import-hint" role="status">Lendo os arquivos…</p>}
      {error && <div className="error" role="alert">{error}</div>}
      {preview && (
        <>
          {conflictItems.length > 0 && (
            <fieldset className="task-scope">
              <legend>{conflictItems.length} item(ns) já existem com outro conteúdo</legend>
              {([["skip", "Manter os atuais"], ["replace", "Substituir pelos importados"], ["duplicate", 'Manter os dois (o importado ganha "(importada)" no nome)']] as const).map(([value, label]) => (
                <label key={value} className="scope-option"><input type="radio" name="conflicts" checked={conflicts === value} onChange={() => { setConflicts(value); setDecisions({}); }} /> {label}</label>
              ))}
              {preview.revision && <p className="catalog-import-hint">Vale para todos. Na lista abaixo, você pode decidir cada um.</p>}
              {ownDecisions > 0 && <p className="catalog-import-hint">{ownDecisions} item(ns) com decisão própria. <button type="button" className="text-button" onClick={() => setDecisions({})}>Usar a escolha geral em todos</button></p>}
            </fieldset>
          )}
          {!items.length ? <div className="empty">Nada para importar: nenhum SKILL.md ou agente válido foi encontrado.</div> : (
            <ul ref={list} tabIndex={-1} className="catalog-import-list" aria-label="Prévia da importação">
              {items.map((item, index) => {
                const { id } = item;
                return (
                  <li key={id ?? `${index}-${item.path}`}>
                    <div className="catalog-import-item">
                      <span className={`chip status-${item.status}`}>{statusLabel[item.status]}</span>
                      <span><strong>{item.name}</strong> <small>{item.kind}{"missingSkills" in item && item.missingSkills.length ? ` · sem as skills ${item.missingSkills.join(", ")}` : ""}{item.kind === "Skill" && item.status === "conflict" && usersOf(item.name).length ? ` · usada por ${namesOf(usersOf(item.name))}` : ""}</small></span>
                    </div>
                    {item.status === "conflict" && item.changes && <Changes name={item.name} changes={item.changes} />}
                    {item.status === "conflict" && id && preview.revision && (
                      <fieldset className="catalog-import-decision">
                        <legend className="sr-only">Decisão para {item.kind.toLocaleLowerCase()} {item.name}</legend>
                        {choices.map((choice) => (
                          <label key={choice} className="scope-option"><input type="radio" name={`decision-${id}`} checked={choiceOf(item) === choice} onChange={() => decide(id, choice)} /> {choiceLabel[choice]}</label>
                        ))}
                      </fieldset>
                    )}
                  </li>
                );
              })}
            </ul>
          )}
          {preview.warnings.map((warning) => <p key={warning} className="catalog-import-warning">{warning}</p>)}
          {preview.ignored.length > 0 && <p className="catalog-import-hint">{preview.ignored.length} arquivo(s) fora do formato foram ignorados.</p>}
          {items.length > 0 && (
            <section className="catalog-import-summary" aria-label="Resumo dos efeitos">
              <strong>O que muda ao confirmar</strong>
              <div role="status">
                <p>{totals("Skills", preview.skills)}</p>
                <p>{totals("Agentes", preview.agents)}</p>
                {replacedSkills.length > 0 && <p className="catalog-import-warning">
                  {!agents ? "Não foi possível conferir quais agentes usam as skills substituídas."
                    : affected.length ? `Substituir muda as skills que ${affected.length} agente(s) recebem nas novas rodadas: ${namesOf(affected)}. O histórico não muda.`
                    : "Nenhum agente atual usa as skills substituídas."}
                </p>}
              </div>
              <ul>
                {conflictItems.filter((item) => actionOf(item) === "replace").map((item) => <li key={`replace-${item.id ?? item.path}`}>{item.kind} {item.name}: a versão atual será substituída.</li>)}
                {conflictItems.filter((item) => actionOf(item) === "duplicate").map((item) => <li key={`copy-${item.id ?? item.path}`}>{item.kind} {item.name}: a atual fica e entra {copyName(item)}.</li>)}
                {preview.agents.filter((item) => item.skills && actionOf(item) !== "skip").map((item) => {
                  const links = linksOf(item.skills ?? [], item.missingSkills);
                  return <li key={`links-${item.id ?? item.path}`}>Agente {actionOf(item) === "duplicate" ? copyName(item) : item.name} usará {links.length ? `as skills: ${links.join(", ")}` : "nenhuma skill"}.</li>;
                })}
              </ul>
              <p className="catalog-import-hint">Nada foi gravado ainda. Se algo falhar ou o catálogo mudar antes da confirmação, nada é importado.</p>
            </section>
          )}
        </>
      )}
      <div className="form-actions">
        <button type="button" className="secondary" disabled={busy} onClick={onCancel}>Cancelar</button>
        {failed && source && preview && <button type="button" className="secondary" disabled={busy || reading} onClick={() => { focusList.current = true; void review(async () => source); }}><RefreshCw size={15} aria-hidden="true" /> Atualizar prévia</button>}
        <button type="button" className="primary" disabled={busy || reading || failed || !source || !preview || !changes} onClick={confirm}>
          {busy ? "Importando…" : changes ? `Importar ${changes} item(ns)` : "Nada a importar"}
        </button>
      </div>
    </div>
  );
}
