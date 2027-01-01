import { createZip, readZip } from "../../adapters/zip.js";
import { exportBundle, parseBundle, previewImport, type BundleFile, type ConflictChoice, type ImportReview } from "../../core/catalog-bundle.js";
import { CatalogUndo } from "../../core/catalog-undo.js";
import type { ControlRoomService } from "../../core/control-room-service.js";
import { SkillCatalog } from "../../core/skill-catalog.js";
import { arrayOfStrings, json, optionalString, readBody, stringField, type JsonBody } from "../http.js";
import type { RouteContext } from "./context.js";

/** The last import of each host, in memory only. It goes away with the service of the host. */
const undos = new WeakMap<ControlRoomService, CatalogUndo>();
function undoOf(service: ControlRoomService): CatalogUndo {
  const undo = undos.get(service) ?? new CatalogUndo();
  undos.set(service, undo);
  return undo;
}

/** Skills and agent profiles of the Eleazar, usable with any provider, one by one or as a .zip (see catalog-bundle.ts). */
export async function routeCatalog(context: RouteContext): Promise<boolean> {
  const { service, url } = context;
  if (url.pathname.startsWith("/api/control-room/catalog/")) return transfer(context, new SkillCatalog(service.store));
  if (url.pathname.startsWith("/api/control-room/skills") || url.pathname.startsWith("/api/control-room/agents")) return items(context, new SkillCatalog(service.store));
  return false;
}

async function transfer({ service, request, response, method, url }: RouteContext, catalog: SkillCatalog): Promise<boolean> {
  if (url.pathname === "/api/control-room/catalog/import/undo") {
    if (method === "GET") return json(response, 200, undoOf(service).preview(catalog));
    if (method !== "POST") return false;
    const revision = stringField(await readBody(request), "revision");
    return json(response, 200, undoOf(service).apply(catalog, revision));
  }
  if (method === "GET" && url.pathname === "/api/control-room/catalog/export") {
    const files = exportBundle(catalog.listSkills(), catalog.listAgents());
    const zip = createZip(files.map((file) => ({ path: `eleazar-catalogo/${file.path}`, data: Buffer.from(file.text, "utf8") })));
    response.writeHead(200, { "content-type": "application/zip", "content-disposition": `attachment; filename="eleazar-catalogo-${new Date().toISOString().slice(0, 10)}.zip"`, "content-length": zip.length });
    response.end(zip);
    return true;
  }
  if (method !== "POST" || (url.pathname !== "/api/control-room/catalog/import/preview" && url.pathname !== "/api/control-room/catalog/import")) return false;
  const body = await readBody(request, 40_000_000);
  const bundle = parseBundle(bundleFiles(body));
  if (url.pathname.endsWith("/preview")) return json(response, 200, previewImport(catalog, bundle));
  const choice = conflictChoice(optionalString(body, "conflicts") ?? "skip");
  return json(response, 200, { ...undoOf(service).import(catalog, bundle, choice, importReview(body)), skillsTotal: catalog.listSkills().length, agentsTotal: catalog.listAgents().length });
}

function conflictChoice(value: unknown): ConflictChoice {
  if (value !== "skip" && value !== "replace" && value !== "duplicate") throw new Error("Escolha invalida para conflitos.");
  return value;
}

/** Absent in older clients. A decision names an item of one preview, so it means nothing without its revision. */
function importReview(body: JsonBody): ImportReview | undefined {
  const { revision, decisions } = body;
  if (revision === undefined && decisions === undefined) return undefined;
  if (typeof revision !== "string" || !revision) throw new Error("Informe a revisao da previa para decidir cada conflito.");
  if (decisions !== undefined && (!decisions || typeof decisions !== "object" || Array.isArray(decisions))) throw new Error("Decisoes invalidas.");
  return { revision, decisions: new Map(Object.entries(decisions ?? {}).map(([id, value]) => [id, conflictChoice(value)])) };
}

async function items({ request, response, method, url }: RouteContext, catalog: SkillCatalog): Promise<boolean> {
  if (method === "GET" && url.pathname === "/api/control-room/skills") return json(response, 200, catalog.listSkills());
  if (method === "GET" && url.pathname === "/api/control-room/agents") return json(response, 200, catalog.listAgents());
  if (method !== "POST") return false;
  if (url.pathname === "/api/control-room/skills") return json(response, 201, catalog.createSkill(skillInput(await readBody(request))));
  if (url.pathname === "/api/control-room/agents") return json(response, 201, catalog.createAgent(agentInput(await readBody(request))));
  const match = /^\/api\/control-room\/(skills|agents)\/([^/]+)\/(update|delete)$/.exec(url.pathname);
  if (!match?.[1] || !match[2] || !match[3]) return false;
  const id = decodeURIComponent(match[2]);
  const body = await readBody(request);
  if (match[1] === "skills") {
    if (match[3] === "delete") { catalog.deleteSkill(id); return json(response, 200, catalog.listSkills()); }
    return json(response, 200, catalog.updateSkill(id, skillInput(body)));
  }
  if (match[3] === "delete") { catalog.deleteAgent(id); return json(response, 200, catalog.listAgents()); }
  return json(response, 200, catalog.updateAgent(id, agentInput(body)));
}

function skillInput(body: JsonBody) {
  return { name: stringField(body, "name"), description: optionalString(body, "description") ?? "", content: stringField(body, "content") };
}

function agentInput(body: JsonBody) {
  const provider = body.provider === null ? null : optionalString(body, "provider") ?? null;
  const model = body.model === null ? null : optionalString(body, "model") ?? null;
  return { name: stringField(body, "name"), role: optionalString(body, "role") ?? "", instructions: typeof body.instructions === "string" ? body.instructions : "",
    skillIds: body.skillIds === undefined ? [] : arrayOfStrings(body.skillIds, "skillIds"), provider, model };
}

/** Files of a catalog import: attached one by one (folder or files) or as a .zip in base64. */
function bundleFiles(body: JsonBody): BundleFile[] {
  if (typeof body.zipBase64 === "string") {
    return readZip(Buffer.from(body.zipBase64, "base64")).filter((entry) => /\.(md|json)$/i.test(entry.path)).map((entry) => ({ path: entry.path, text: entry.data.toString("utf8") }));
  }
  if (!Array.isArray(body.files) || body.files.length > 5_000) throw new Error("Envie os arquivos da pasta ou um .zip.");
  return body.files.map((item) => {
    if (!item || typeof item !== "object" || typeof (item as BundleFile).path !== "string" || typeof (item as BundleFile).text !== "string") throw new Error("Arquivo invalido na importacao.");
    return { path: (item as BundleFile).path, text: (item as BundleFile).text };
  });
}
