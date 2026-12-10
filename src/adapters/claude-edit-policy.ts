import { lstatSync, realpathSync } from "node:fs";
import { isAbsolute, join, parse, relative, resolve, sep } from "node:path";
import type { EditPolicy, ScopedEditDecision } from "../core/contracts.js";

interface EditTool { name?: string | null; kind?: string | null; rawInput?: unknown; _meta?: unknown; locations?: Array<{ path: string }> | null; }
const protectedNames = new Set([".git", ".eleazar", ".ssh", ".aws", ".azure", ".gnupg", ".kube", ".codex", ".claude", ".agents", ".npmrc", ".netrc", "_netrc", "credentials", "credentials.json", "id_rsa", "id_ed25519"]);
function contained(root: string, path: string): boolean { const rest = relative(root, path); return rest === "" || !isAbsolute(rest) && rest !== ".." && !rest.startsWith(`..${sep}`); }
function checkedParts(path: string): string[] {
  if (!isAbsolute(path) || path.length > 500 || /[\x00-\x1f]/.test(path) || path.startsWith("\\\\") || path.startsWith("//")) throw new Error("Caminho local absoluto obrigatório.");
  const parts = path.slice(parse(path).root.length).split(/[\\/]/);
  if (parts.some((part) => !part || part === "." || part === ".." || /[:<>"|?*]/.test(part) || /[. ]$/.test(part) || /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(part))) throw new Error("Caminho ambíguo ou reservado.");
  return parts;
}
const areaExcluded = new Set(["node_modules", "dist", "build", "target"]);
const areaPart = (part: string) => !part || part.startsWith(".") || areaExcluded.has(part.toLowerCase()) || protectedPart(part);
function protectedPart(part: string): boolean { return protectedNames.has(part.toLowerCase()) || /^\.env(?:\.|$)/i.test(part) || /\.(?:key|pem|p12|pfx)$/i.test(part); }

/** Native canonical paths also expose Win32 short-name aliases before testing protected names. */
function canonical(path: string, allowMissing: boolean): string {
  const parts = checkedParts(path);
  let current = parse(path).root;
  for (let index = 0; index < parts.length; index += 1) {
    current = join(current, parts[index]!);
    let info;
    try { info = lstatSync(current); } catch (error) {
      if (allowMissing && (error as NodeJS.ErrnoException).code === "ENOENT") return resolve(current, ...parts.slice(index + 1));
      throw error;
    }
    if (info.isSymbolicLink() || info.isFile() && info.nlink > 1) throw new Error("Links, junctions e arquivos com múltiplos vínculos não são permitidos.");
    if (index < parts.length - 1 && !info.isDirectory() || index === parts.length - 1 && !info.isFile() && !info.isDirectory()) throw new Error("Tipo de caminho não permitido.");
    current = realpathSync.native(current);
    checkedParts(current);
  }
  return current;
}

/** Area reads are individually approved by the host, not just by the provider's working directory. */
export function claudeAreaReadDecision(tool: EditTool, root: string): ScopedEditDecision {
  const deny = (): ScopedEditDecision => ({ decision: "deny", reason: "Leitura sem arquivo local verificável na Área.", locations: [] });
  if (tool.name !== "Read" || tool.kind !== "read" || tool._meta && (typeof tool._meta !== "object" || Object.keys(tool._meta).length) ||
    !tool.rawInput || typeof tool.rawInput !== "object" || Array.isArray(tool.rawInput)) return deny();
  const { file_path: path, offset, limit, ...rest } = tool.rawInput as Record<string, unknown>;
  if (typeof path !== "string" || Object.keys(rest).length || [offset, limit].some((field) =>
    field !== undefined && (typeof field !== "number" || !Number.isSafeInteger(field) || field < 0)) ||
    !tool.locations?.length || tool.locations.length > 20) return deny();
  try {
    const target = canonical(path, false);
    const base = canonical(root, false);
    if (!contained(base, target) || relative(base, target).split(sep).some(areaPart) ||
      !lstatSync(target).isFile() || tool.locations.some((location) => canonical(location.path, false) !== target)) return deny();
    return { decision: "approve", reason: "Leitura verificada na Área.", locations: [target] };
  } catch { return deny(); }
}

/** Only the pinned Claude Edit/Write shapes are eligible, never a title that happens to say Edit. */
export function claudeEditDecision(tool: EditTool, roots: readonly string[], policy: EditPolicy, managedRoots: readonly string[] = [], area = false): ScopedEditDecision {
  const deny = (reason: string): ScopedEditDecision => ({ decision: "deny", reason, locations: [] });
  if (policy !== "scope" && policy !== "review") return deny("Política de edição inválida.");
  if (tool._meta && (typeof tool._meta !== "object" || Array.isArray(tool._meta) || Object.keys(tool._meta).length)) return deny("Metadados externos ou de elevação não são elegíveis.");
  if (tool.kind !== "edit" || tool.name !== "Edit" && tool.name !== "Write") return deny("Ferramenta não elegível para edição no escopo.");
  const input = tool.rawInput;
  if (!input || typeof input !== "object" || Array.isArray(input)) return deny("Metadados de edição ausentes.");
  const fields = input as Record<string, unknown>;
  const known = tool.name === "Edit" ? ["file_path", "old_string", "new_string", "replace_all"] : ["file_path", "path", "content", "file_text", "file_content"];
  if (Object.keys(fields).some((key) => !known.includes(key))) return deny("Metadados de edição não reconhecidos.");
  const path = fields.file_path ?? (tool.name === "Write" ? fields.path : undefined);
  if (typeof path !== "string" || fields.path !== undefined && fields.path !== path) return deny("Caminhos de entrada divergentes.");
  if (tool.name === "Edit" && (typeof fields.old_string !== "string" || typeof fields.new_string !== "string" || fields.replace_all !== undefined && typeof fields.replace_all !== "boolean")) return deny("Formato Edit inválido.");
  const texts = [fields.content, fields.file_text, fields.file_content].filter((value) => value !== undefined && value !== null);
  if (tool.name === "Write" && (!texts.length || texts.some((value) => typeof value !== "string" || value !== texts[0]))) return deny("Formato Write inválido ou divergente.");
  if (!tool.locations?.length || tool.locations.length > 20) return deny("Edição sem localização verificável.");
  try {
    const allowed = roots.map((root) => canonical(root, false));
    const managed = managedRoots.map((root) => canonical(root, false));
    if (allowed.some((root) => {
      if (!lstatSync(root).isDirectory()) return true;
      // The host can bind a narrower scope inside a provisioned worktree without
      // granting that whole worktree or accepting protected descendants as roots.
      const worktree = managed.find((candidate) => contained(candidate, root) &&
        !relative(candidate, root).split(sep).some(protectedPart));
      return checkedParts(root).some((part) => protectedPart(part) && !(part.toLowerCase() === ".eleazar" && worktree));
    })) return deny("Raiz protegida não autorizada pelo host.");
    const target = canonical(path, tool.name === "Write");
    const root = allowed.find((root) => contained(root, target) && !relative(root, target).split(sep).some(area ? areaPart : protectedPart));
    if (!root || tool.locations.some((location) => canonical(location.path, tool.name === "Write") !== target)) return deny("Localizações divergentes, protegidas ou fora do escopo.");
    if (lstatSync(target, { throwIfNoEntry: false })?.isDirectory()) return deny("O destino não é um arquivo.");
    const removal = tool.name === "Edit" && fields.new_string === "" || tool.name === "Write" && texts[0] === "" && lstatSync(target, { throwIfNoEntry: false }) !== undefined;
    return { decision: policy === "review" || removal ? "manual" : "approve", reason: removal ? "Remoção de conteúdo exige revisão." : policy === "review" ? "Revisar edições neste turno." : "Edit/Write verificado nas raízes deste turno.", locations: [target] };
  } catch { return deny("Caminho protegido, ambíguo, vinculado ou inacessível."); }
}
