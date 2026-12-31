import { createHash } from "node:crypto";
import { lstatSync, realpathSync } from "node:fs";
import { isAbsolute, join, parse, relative, resolve, sep } from "node:path";
import type { AgentProposedChange, EditPolicy, ScopedEditDecision } from "../core/contracts.js";
import type { EffectiveAutonomy } from "../core/autonomy.js";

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
  return readDecision(tool, [root], true);
}

function readDecision(tool: EditTool, roots: readonly string[], area: boolean): ScopedEditDecision {
  const deny = (): ScopedEditDecision => ({ decision: "deny", reason: "Leitura sem arquivo local verificável na Área.", locations: [] });
  if (tool.name !== "Read" || tool.kind !== "read" || tool._meta && (typeof tool._meta !== "object" || Object.keys(tool._meta).length) ||
    !tool.rawInput || typeof tool.rawInput !== "object" || Array.isArray(tool.rawInput)) return deny();
  const { file_path: path, offset, limit, ...rest } = tool.rawInput as Record<string, unknown>;
  if (typeof path !== "string" || Object.keys(rest).length || [offset, limit].some((field) =>
    field !== undefined && (typeof field !== "number" || !Number.isSafeInteger(field) || field < 0)) ||
    !tool.locations?.length || tool.locations.length > 20) return deny();
  try {
    const target = canonical(path, false);
    const bases = area ? roots.map(root => canonical(root, false)) : roots;
    if (!bases.some(root => contained(root, target) && !relative(root, target).split(sep).some(area ? areaPart : protectedPart)) ||
      !lstatSync(target).isFile() || tool.locations.some((location) => canonical(location.path, false) !== target)) return deny();
    return { decision: "approve", reason: "Leitura verificada na Área.", locations: [target] };
  } catch { return deny(); }
}

/** The identity is checked after a human decision, never sent to the audit log. */
export function claudeAutonomyDecision(tool: EditTool, roots: readonly string[], policy: EditPolicy,
  autonomy: EffectiveAutonomy, managedRoots: readonly string[] = [], area = false): ScopedEditDecision & { identity?: string } {
  const deny = (reason: string): ScopedEditDecision => ({ decision: "deny", reason, locations: [] });
  try {
    if (policy !== "scope" && policy !== "review" || !["supervised", "automatic", "advanced"].includes(autonomy.profile) ||
      !Array.isArray(autonomy.paths) || tool._meta != null && (typeof tool._meta !== "object" || Array.isArray(tool._meta) || Object.keys(tool._meta).length)) {
      return deny("Perfil ou metadados incompatíveis.");
    }
    const allowed = checkedRoots(roots, managedRoots);
    const verified = tool.name === "Read" ? readDecision(tool, allowed, area) : claudeEditDecision(tool, roots, policy, managedRoots, area);
    const path = verified.locations[0];
    if (!path || verified.decision === "deny") return verified;
    const info = lstatSync(path, { bigint: true, throwIfNoEntry: false });
    if (info ? !info.isFile() || info.nlink !== 1n : tool.name !== "Write") return deny("Arquivo não verificável.");
    const action = tool.name === "Read" ? "read" : info ? "edit" : "create";
    const rule = autonomy.rules[action];
    if (rule !== "allow" && rule !== "ask") return deny("Operação bloqueada pelo perfil de autonomia.");
    let review = verified.decision === "manual" || rule === "ask";
    const fold = (value: string) => process.platform === "win32" ? value.normalize("NFC").toLowerCase() : value.normalize("NFC");
    // A nested root cannot hide a restriction on another applicable root.
    const relatives = allowed.filter(base => contained(base, path)).map(base => fold(relative(base, path).split(sep).join("/")));
    for (const entry of autonomy.paths) {
      if (!entry.path || entry.path.includes("\\") || entry.path.split("/").some(part => !part || part === "." || part === "..") ||
        !["deny", "read-only", "review"].includes(entry.access)) return deny("Regra de caminho inválida.");
      const prefix = fold(entry.path);
      if (!relatives.some(item => item === prefix || item.startsWith(prefix + "/"))) continue;
      if (entry.access === "deny" || action !== "read" && entry.access === "read-only") return deny("Operação bloqueada por regra de caminho.");
      if (action !== "read" && entry.access === "review") review = true;
    }
    const identity = info ? [action, info.dev, info.ino, info.ctimeNs, info.size].join(":") : action;
    return { decision: review ? "manual" : "approve", locations: [path], identity,
      reason: review ? "A operação exige revisão." : "Operação permitida pelo perfil de autonomia." };
  } catch { return deny("Perfil ou caminho não verificável."); }
}

/** What an Edit/Write already verified would write. `identity` is the state of the file at that verification. */
export function claudeProposedChange(tool: EditTool, identity: string): AgentProposedChange | null {
  if (tool.kind !== "edit" || !tool.rawInput || typeof tool.rawInput !== "object") return null;
  const fields = tool.rawInput as Record<string, unknown>;
  const edit = tool.name === "Edit";
  const before = edit ? fields.old_string : null;
  const after = edit ? fields.new_string : fields.content ?? fields.file_text ?? fields.file_content;
  if (typeof after !== "string" || (before !== null && typeof before !== "string")) return null;
  const replaceAll = fields.replace_all === true;
  const digest = createHash("sha256").update(JSON.stringify([tool.name, fields.file_path ?? fields.path, before, after, replaceAll, identity])).digest("hex");
  return { digest, before, after, replaceAll };
}

function checkedRoots(roots: readonly string[], managedRoots: readonly string[]): string[] {
  const allowed = roots.map((root) => canonical(root, false));
  const managed = managedRoots.map((root) => canonical(root, false));
  for (const root of allowed) {
    // A narrower scope in a host-provisioned worktree still excludes protected descendants.
    const worktree = managed.find((candidate) => contained(candidate, root) &&
      !relative(candidate, root).split(sep).some(protectedPart));
    if (!lstatSync(root).isDirectory() || checkedParts(root).some((part) =>
      protectedPart(part) && !(part.toLowerCase() === ".eleazar" && worktree))) throw Error("Raiz protegida.");
  }
  return allowed;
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
    const allowed = checkedRoots(roots, managedRoots);
    const target = canonical(path, tool.name === "Write");
    const root = allowed.find((root) => contained(root, target) && !relative(root, target).split(sep).some(area ? areaPart : protectedPart));
    if (!root || tool.locations.some((location) => canonical(location.path, tool.name === "Write") !== target)) return deny("Localizações divergentes, protegidas ou fora do escopo.");
    if (lstatSync(target, { throwIfNoEntry: false })?.isDirectory()) return deny("O destino não é um arquivo.");
    const removal = tool.name === "Edit" && fields.new_string === "" || tool.name === "Write" && texts[0] === "" && lstatSync(target, { throwIfNoEntry: false }) !== undefined;
    return { decision: policy === "review" || removal ? "manual" : "approve", reason: removal ? "Remoção de conteúdo exige revisão." : policy === "review" ? "Revisar edições neste turno." : "Edit/Write verificado nas raízes deste turno.", locations: [target] };
  } catch { return deny("Caminho protegido, ambíguo, vinculado ou inacessível."); }
}
