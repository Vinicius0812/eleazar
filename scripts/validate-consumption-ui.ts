/**
 * Visual validation of `#/consumption`, of the routing simulator or of the goals, on Windows, in Edge or Chrome (headless) and
 * in the local Electron: light and dark, wide and narrow. Everything is synthetic and temporary: database, browser profiles and
 * build of the interface. The local server only answers GET and the simulation or, for the goals, what the panel registers,
 * plans by hand, decides and previews. Nothing starts an agent, and names other than 127.0.0.1 do not resolve. Captures go to a folder ignored by Git.
 *
 *   npm run validate:consumption-ui -- [--browser auto|edge|chrome] [--skip-browser] [--skip-electron] [--json]
 *   npm run validate:routing-ui -- [the same options]
 *   npm run validate:goals-ui -- [the same options]
 *   npm run validate:catalog-ui -- [the same options]    skills and agents; besides reading, only previews an import
 */
import { mkdir, mkdtemp, readdir, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { extname, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { isDeepStrictEqual, parseArgs } from "node:util";

import Database from "better-sqlite3";

import { createControlRoomApi } from "../src/control-room/local-api.js";
import { createLocalControlRoomService } from "../src/control-room/local-service.js";
import type { CenterFigures, CenterFilter, ConsumptionCenter } from "../src/core/consumption-center-types.js";
import { consumptionCenter } from "../src/core/consumption-center.js";
import { consumptionCsv, consumptionExport, type ConsumptionExport } from "../src/core/consumption-export.js";
import { consumptionTokenFields } from "../src/core/consumption.js";
import { SqliteControlRoomStore } from "../src/persistence/sqlite-control-room-store.js";
import { catalogPosts, catalogReady, inspectCatalog, prepareCatalog } from "./catalog-ui-check.js";
import { checkCenter } from "./consumption-center-check.js";
import { configureConsumptionCenter, seedConsumptionCenter } from "./consumption-center-data.js";
import { findBrowser, openBrowser, openElectron, type BrowserChoice, type Engine } from "./consumption-ui-engines.js";
import { goalPanelPosts, inspectGoals, prepareGoals, type GoalsView } from "./goals-ui-check.js";
import { prepareRouting, routingReady, runSimulator, simulatorProblems, type SimulatorReading } from "./routing-ui-check.js";

const { values } = parseArgs({ options: { page: { type: "string", default: "consumption" }, browser: { type: "string", default: "auto" }, "skip-browser": { type: "boolean", default: false }, "skip-electron": { type: "boolean", default: false },
  json: { type: "boolean", default: false } } });
if (process.platform !== "win32") throw new Error("Esta validação foi feita para o Windows.");
const folders: Record<string, string> = { consumption: "consumo", routing: "roteamento", goals: "metas", catalog: "catalogo" };
if (!Object.hasOwn(folders, values.page)) throw new Error("--page aceita consumption, routing, goals ou catalog.");
if (!["auto", "edge", "chrome"].includes(values.browser)) throw new Error("--browser aceita auto, edge ou chrome.");
if (values["skip-browser"] && values["skip-electron"]) throw new Error("Não sobrou nada para validar.");

const root = join(import.meta.dirname, "..");
const ui = join(root, "apps/control-room");
const variants = [["light", "largo", 1440, 920], ["dark", "largo", 1440, 920], ["light", "estreito", 390, 844], ["dark", "estreito", 390, 844]] as const;
type Variant = (typeof variants)[number];
interface Check { engine: string; variant: string; name: string; ok: boolean; detail?: string }
const checks: Check[] = [];
const log = (text: string) => { if (!values.json) console.log(text); };
const failure = (error: unknown) => error instanceof Error ? error.message : String(error);

/** Only the interface, for this run. `envDir` is an empty folder, so no `.env` is read. */
async function buildUi(output: string, envDir: string): Promise<void> {
  process.env.VITE_CONTROL_ROOM_API = "/api/control-room";
  const vite = await import(pathToFileURL(join(ui, "node_modules/vite/dist/node/index.js")).href) as { build(config: object): Promise<unknown> };
  await vite.build({ root: ui, configFile: join(ui, "vite.config.ts"), envDir, logLevel: "error", build: { outDir: output, emptyOutDir: true } });
}

const types: Record<string, string> = { ".html": "text/html", ".js": "text/javascript", ".css": "text/css", ".svg": "image/svg+xml", ".png": "image/png", ".woff2": "font/woff2", ".woff": "font/woff",
  ".ttf": "font/ttf" };
/** None starts an agent, allows an action of one, commits nor pushes. The goals written here are in the temporary database. */
const harmlessPosts = values.page === "goals" ? goalPanelPosts : values.page === "catalog" ? catalogPosts : /^\/api\/control-room\/routing\/simulation$/;
async function serve(directory: string, api: Server): Promise<{ server: Server; origin: string }> {
  const files = new Map<string, { type: string; body: Buffer }>();
  for (const file of await readdir(directory, { recursive: true })) {
    const type = types[extname(file)];
    if (type) files.set(`/${file.replaceAll("\\", "/")}`, { type, body: await readFile(join(directory, file)) });
  }
  const server = createServer((request, response) => {
    const path = (request.url ?? "/").split("?")[0]!;
    if (request.method !== "GET" && !(request.method === "POST" && harmlessPosts.test(path))) { response.writeHead(405).end(); return; }
    if (path.startsWith("/api/")) { api.emit("request", request, response); return; }
    const file = files.get(path === "/" ? "/index.html" : path);
    if (!file) { response.writeHead(404).end(); return; }
    response.writeHead(200, { "content-type": file.type, "x-content-type-options": "nosniff", "cache-control": "no-store", "content-security-policy":
      "default-src 'self'; connect-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; worker-src 'self' blob:; font-src 'self' data:; object-src 'none'; base-uri 'none'" });
    response.end(file.body);
  });
  await new Promise<void>((resolve, reject) => { server.once("error", reject).listen(0, "127.0.0.1", resolve); });
  return { server, origin: `http://127.0.0.1:${(server.address() as AddressInfo).port}` };
}

async function evaluate<T>(engine: Engine, expression: string): Promise<T> {
  const { result, exceptionDetails } = await engine.send<{ result: { value: T }; exceptionDetails?: { text: string; exception?: { description?: string } } }>("Runtime.evaluate",
    { expression, awaitPromise: true, returnByValue: true });
  if (exceptionDetails) throw new Error(exceptionDetails.exception?.description ?? exceptionDetails.text);
  return result.value;
}
async function waitFor(engine: Engine, expression: string, what: string): Promise<void> {
  let last = "";
  for (const limit = Date.now() + 30_000; Date.now() < limit; await delay(200)) {
    // The page may be changing, and then there is nothing to ask yet.
    try { if (await evaluate<boolean>(engine, expression)) return; } catch (error) { last = ` ${failure(error)}`; }
  }
  throw new Error(`A página não ficou pronta em 30 s: ${what}.${last}`);
}

interface PageReading {
  theme: string; width: number; documentWidth: number; alerts: string[]; figure: string; composition: string[]; bars: number; rows: string[][];
  sections: Array<{ name: string; left: number; right: number; top: number; bottom: number }>;
  tables: Array<{ name: string; contained: boolean }>;
  contrast: Array<{ name: string; ratio: number }>;
}
/** Where each page keeps its sections, and one element of each kind of text for the contrast. */
interface PageView { root: string; sections: string; contrast: ReadonlyArray<readonly [name: string, selector: string]> }
const consumptionView: PageView = { root: ".consumption-page", sections: ".consumption-page", contrast: [["total", ".consumption-figure"], ["texto auxiliar", ".orchestration-meta"], ["cartão", ".usage-total small"],
  ["tabela", '[aria-label="Consumo por projeto"] tbody td'], ["exportar", '[aria-label="Exportação do consumo"] button']] };
const routingView: PageView = { root: ".orchestration-page", sections: ".orchestration-page > .usage-history", contrast: [["escolha", '[aria-label="Resultado da simulação"] p strong'], ["texto auxiliar", ".orchestration-meta"],
  ["provedor", ".routing-assumption legend"], ["campo", '[aria-label="Cota usada de Codex, em %"]'], ["tabela", ".routing-comparison tbody td"], ["motivo", ".routing-comparison tbody small"],
  ["simular", 'form[aria-label="Simulador de roteamento"] button.primary']] };
/** The contrast of every text of the goals is measured by its own check. */
const goalsView: PageView = { root: ".goals-page", sections: ".goals-page", contrast: [] };
const catalogView: PageView = { root: ".catalog-page", sections: ".catalog-page", contrast: [["uso na lista", ".catalog-item:not(.selected) small:last-child"], ["uso na selecionada", ".catalog-item.selected small:last-child"],
  ["impacto", ".catalog-impact strong"], ["aviso", ".catalog-impact p"], ["agente", ".catalog-impact a"], ["contagem", '.catalog-list [role="status"]'], ["filtro", ".catalog-usage-filter .select-value"]] };
// Plain text, because functions compiled by tsx carry helpers that do not exist in the page.
const readPage = ({ root, sections, contrast }: PageView) => String.raw`(() => {
  const page = document.querySelector(${JSON.stringify(root)});
  const text = (element) => element ? element.textContent.trim() : "";
  const all = (selector) => [...page.querySelectorAll(selector)];
  const canvas = document.createElement("canvas");
  canvas.width = canvas.height = 1;
  const context = canvas.getContext("2d", { willReadFrequently: true });
  const rgba = (color) => { context.clearRect(0, 0, 1, 1); context.fillStyle = color; context.fillRect(0, 0, 1, 1); return [...context.getImageData(0, 0, 1, 1).data]; };
  const luminance = (color) => { const [r, g, b] = color.map((value) => value / 255).map((value) => value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4); return 0.2126 * r + 0.7152 * g + 0.0722 * b; };
  const background = (element) => { for (let item = element; item; item = item.parentElement) { const color = rgba(getComputedStyle(item).backgroundColor); if (color[3] === 255) return color; } return [255, 255, 255, 255]; };
  const contrast = (name, element) => { if (!element) return { name, ratio: 0 }; const [a, b] = [luminance(rgba(getComputedStyle(element).color)), luminance(background(element))]; return { name, ratio: (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05) }; };
  const box = (element) => { const { left, right, top, bottom } = element.getBoundingClientRect(); return { left, right, top, bottom }; };
  return {
    theme: document.documentElement.dataset.theme, width: document.documentElement.clientWidth, documentWidth: document.documentElement.scrollWidth,
    alerts: all('[role="alert"]').map(text), figure: text(page.querySelector(".consumption-figure")),
    composition: all('[aria-labelledby="consumption-composition"] li strong').map(text), bars: all(".consumption-bars button").length,
    rows: all('[aria-label="Consumo por projeto"] tbody tr').map((row) => [...row.children].map(text)),
    sections: [...document.querySelector(${JSON.stringify(sections)}).children].filter((item) => item.getBoundingClientRect().height > 1).map((item) => ({ name: item.getAttribute("aria-labelledby") || item.getAttribute("aria-label") || item.className || item.tagName, ...box(item) })),
    tables: all(".consumption-table, .routing-table").map((item) => ({ name: item.getAttribute("aria-label") || "tabela", contained: item.scrollWidth <= item.clientWidth + 1 || ["auto", "scroll"].includes(getComputedStyle(item).overflowX) })),
    contrast: ${JSON.stringify(contrast)}.map(([name, selector]) => contrast(name, page.querySelector(selector)))
  };
})()`;
/** Uses the real buttons, but keeps the file in memory instead of downloading it. */
const readExports = String.raw`(async () => {
  const files = [];
  const create = URL.createObjectURL;
  const until = async (test, what) => { for (let turn = 0; turn < 150; turn += 1) { if (test()) return; await new Promise((resolve) => setTimeout(resolve, 100)); } throw new Error(what); };
  URL.createObjectURL = (blob) => { files.push({ blob, name: "" }); return "blob:validacao"; };
  HTMLAnchorElement.prototype.click = function () { if (files.length) files.at(-1).name = this.download; };
  try {
    for (const label of ["Exportar CSV", "Exportar JSON"]) {
      const button = [...document.querySelectorAll(".consumption-page button")].find((item) => item.textContent === label);
      if (!button) throw new Error("O botão " + label + " não apareceu.");
      const before = files.length;
      await until(() => !button.disabled, label + " continuou desativado.");
      button.click();
      await until(() => files.length > before && files.at(-1).name, label + " não gerou o arquivo.");
    }
  } finally { URL.createObjectURL = create; delete HTMLAnchorElement.prototype.click; }
  return Promise.all(files.map(async ({ blob, name }) => ({ name, text: new TextDecoder("utf-8", { ignoreBOM: true }).decode(await blob.arrayBuffer()) })));
})()`;

// What the page must show, written here on its own: the functions of the interface are what is being checked.
const number = (value: number) => value.toLocaleString("pt-BR");
const tokens = (value: number | null) => value === null ? "Não informado" : number(value);
function expectedRows({ group }: ConsumptionCenter): string[][] {
  const cells = (figures: CenterFigures) => [...consumptionTokenFields.map((field) => tokens(figures.tokens[field].total)), number(figures.calls), number(figures.withoutTotal)];
  return [...group.items.map(({ key, label, figures, previous }) => [key === "~" ? "Sem projeto" : label ?? "", ...cells(figures), previous?.calls ? tokens(previous.tokens.total.total) : "Sem registros"]),
    ...(group.rest ? [[`Demais (${number(group.count - group.items.length)})`, ...cells(group.rest), "—"]] : [])];
}

interface Expected { hash: string; consumption?: { center: ConsumptionCenter; exported: ConsumptionExport }; routing?: Awaited<ReturnType<typeof prepareRouting>>;
  goals?: { view: GoalsView; traces(): Promise<string> }; catalog?: ReturnType<typeof prepareCatalog> }
async function capture(engine: Engine, path: string, width: number): Promise<string> {
  const { data } = await engine.send<{ data: string }>("Page.captureScreenshot", { format: "png" });
  const image = Buffer.from(data, "base64");
  await writeFile(path, image);
  // Width in the header of the PNG. A blank capture compresses to almost nothing.
  return image.readUInt32BE(16) !== width ? `largura ${image.readUInt32BE(16)}` : image.byteLength < 10_000 ? `só ${image.byteLength} bytes` : "";
}

async function validate(engine: Engine, origin: string, output: string, pages: readonly Expected[]): Promise<void> {
  const [exceptions, external]: [string[], string[]] = [[], []];
  engine.on((method, params) => {
    if (method === "Runtime.exceptionThrown") {
      const { text, exception } = params.exceptionDetails as { text: string; exception?: { description?: string } };
      exceptions.push(exception?.description ?? text);
    }
    if (method === "Network.requestWillBeSent") {
      const { url } = params.request as { url: string };
      if (/^(https?|wss?):/.test(url) && new URL(url).origin !== origin) external.push(url);
    }
  });
  for (const domain of ["Page", "Runtime", "Network"]) await engine.send(`${domain}.enable`);
  await engine.send("Emulation.setEmulatedMedia", { features: [{ name: "prefers-reduced-motion", value: "reduce" }] });

  const run = async ([theme, size, width, height]: Variant, { hash, consumption, routing, goals, catalog }: Expected, first: boolean) => {
    const variant = `${theme === "light" ? "claro" : "escuro"}-${size}${goals ? `-${goals.view.name}` : ""}`;
    const check = (name: string, problems: string | string[]) => {
      const detail = [problems].flat().filter(Boolean).slice(0, 5).join("; ");
      checks.push({ engine: engine.name, variant, name, ok: !detail, ...(detail ? { detail } : {}) });
      if (detail) log(`  FALHOU ${variant}, ${name}: ${detail}`);
    };
    const { identifier } = await engine.send<{ identifier: string }>("Page.addScriptToEvaluateOnNewDocument",
      { source: `try { localStorage.clear(); localStorage.setItem("eleazar.theme", "${theme}"); } catch {}` });
    try {
      await engine.send("Emulation.setDeviceMetricsOverride", { width, height, deviceScaleFactor: 1, mobile: false });
      // Another address each time: with only another hash, the page would not load again.
      await engine.send("Page.navigate", { url: `${origin}/?v=${variant}${hash}` });
      await waitFor(engine, `(async () => { await document.fonts.ready; const page = document.querySelector(".consumption-page");
        return location.search === "?v=${variant}" && ${goals ? goals.view.ready : catalog ? catalogReady : routing ? routingReady : `Boolean(page?.querySelector("#consumption-groups") && page.querySelector("table")) && !page.textContent.includes("Consultando")`}; })()`, variant);
      if (routing) {
        const problems = simulatorProblems(await evaluate<SimulatorReading>(engine, runSimulator), routing.expected);
        check("escolha simulada", problems.choice);
        check("comparativo", problems.rows);
        check("motivos", problems.reasons);
        check("sem gravação nem execução", routing.traces());
      }
      if (goals) {
        const found = await inspectGoals({ evaluate: (expression) => evaluate(engine, expression), send: (method, params) => engine.send(method, params),
          waitFor: (expression, what) => waitFor(engine, expression, what), capture: (name) => capture(engine, join(output, `${engine.name}-${variant}-${name}.png`), width) }, goals.view);
        for (const { name, problems } of found) check(name, problems);
        check("sem execução nem mudança nas metas de referência", await goals.traces());
      }
      if (catalog) {
        const found = await inspectCatalog({ evaluate: (expression) => evaluate(engine, expression), send: (method, params) => engine.send(method, params),
          waitFor: (expression, what) => waitFor(engine, expression, what), capture: (name) => capture(engine, join(output, `${engine.name}-${variant}-${name}.png`), width) });
        for (const { name, problems } of found) check(name, problems);
        check("sem gravação", catalog.traces());
      }
      await delay(300);
      const page = await evaluate<PageReading>(engine, readPage(goals ? goalsView : catalog ? catalogView : routing ? routingView : consumptionView));

      check("tema", page.theme === theme ? "" : `tema ${page.theme}`);
      check("sem alerta na página", page.alerts);
      check("largura da página", page.documentWidth <= page.width + 1 ? "" : `${page.documentWidth}px em ${page.width}px`);
      check("seções dentro da tela", page.sections.filter(({ left, right }) => left < -1 || right > page.width + 1).map(({ name, left, right }) => `${name} de ${Math.round(left)} a ${Math.round(right)}`));
      check("seções sem sobreposição", page.sections.flatMap(({ name, top }, index) => index && top < page.sections[index - 1]!.bottom - 1 ? [name] : []));
      check("tabelas com rolagem própria", page.tables.filter(({ contained }) => !contained).map(({ name }) => name));
      if (!goals) check("contraste de 4,5", page.contrast.filter(({ ratio }) => ratio < 4.5).map(({ name, ratio }) => `${name} ${ratio.toFixed(2)}`));

      if (consumption) {
        const { center } = consumption;
        const { totals, timeline } = center;
        const figure = `${totals.withoutTotal ? "Mínimo de " : ""}${number(totals.tokens.total.total ?? 0)} tokens`;
        check("total do período", page.figure === figure ? "" : `"${page.figure}" em vez de "${figure}"`);
        check("composição", isDeepStrictEqual(page.composition, consumptionTokenFields.map((field) => tokens(totals.tokens[field].total))) ? "" : page.composition.join(" | "));
        check("barras do gráfico", page.bars === timeline.buckets.length ? "" : `${page.bars} em vez de ${timeline.buckets.length}`);
        const rows = expectedRows(center);
        check("tabela de grupos", page.rows.length === rows.length ? rows.flatMap((row, index) => isDeepStrictEqual(page.rows[index], row) ? [] : [`linha ${index + 1}: ${page.rows[index]!.join(" | ")}`])
          : `${page.rows.length} linhas em vez de ${rows.length}`);
      }

      if (consumption && first) {
        const { exported } = consumption;
        const [csv, json] = await evaluate<Array<{ name: string; text: string }>>(engine, readExports);
        check("CSV pelo botão", [/^eleazar-consumo-[\d-]{10}\.csv$/.test(csv!.name) ? "" : csv!.name, csv!.text === consumptionCsv(exported) ? "" : "conteúdo diferente"]);
        const { exportedAt: _own, ...data } = JSON.parse(json!.text) as ConsumptionExport;
        const { exportedAt: _expected, ...expected } = exported;
        check("JSON pelo botão", isDeepStrictEqual(data, expected) ? "" : "conteúdo diferente");
      }

      check("captura da tela", await capture(engine, join(output, `${engine.name}-${variant}-tela.png`), width));
      // The document itself scrolls, so a taller screen shows the whole page. The limit is the largest safe image.
      const full = Math.min(12_000, await evaluate<number>(engine, "document.documentElement.scrollHeight"));
      await engine.send("Emulation.setDeviceMetricsOverride", { width, height: Math.max(full, height), deviceScaleFactor: 1, mobile: false });
      await delay(500);
      check("captura completa", await capture(engine, join(output, `${engine.name}-${variant}-completa.png`), width));
    } catch (error) { check("execução", failure(error)); }
    finally { await engine.send("Page.removeScriptToEvaluateOnNewDocument", { identifier }).catch(() => undefined); }
    check("sem erro de JavaScript", exceptions.splice(0));
    check("sem endereço externo", external.splice(0));
  };
  for (const [index, variant] of variants.entries()) for (const page of pages) await run(variant, page, index === 0);
}

const day = (date: Date) => `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`;
const temp = await mkdtemp(join(await realpath(tmpdir()), "eleazar-consumo-ui-"));
const output = join(root, "docs/telas/auditoria", `${folders[values.page]}-${new Date().toISOString().replace(/[:.]/g, "-")}`);
const engines: Record<string, string> = {};
let store: SqliteControlRoomStore | undefined;
let server: Server | undefined;
let db: Database.Database | undefined;
let endGoals: (() => Promise<void>) | undefined;
try {
  await mkdir(output, { recursive: true });
  await mkdir(join(temp, "env"));
  log("Compilando a interface em uma pasta temporária…");
  await buildUi(join(temp, "ui"), join(temp, "env"));

  const now = new Date();
  const path = join(temp, "control-room.sqlite");
  store = new SqliteControlRoomStore(path);
  const ago = (days: number) => day(new Date(now.getFullYear(), now.getMonth(), now.getDate() - days));
  // Closed days, so that the numbers do not change while the validation runs.
  const filter: CenterFilter = { period: "custom", from: ago(29), to: ago(1), groupBy: "projectId" };
  db = new Database(path);
  let expected: Expected[];
  let services: Parameters<typeof createControlRoomApi>[0];
  if (values.page === "goals") {
    const goals = await prepareGoals(store, temp);
    endGoals = goals.close;
    services = goals.services;
    expected = goals.views.map((view) => ({ hash: view.hash, goals: { view, traces: goals.traces } }));
  } else if (values.page === "catalog") {
    services = { service: createLocalControlRoomService(store) };
    const catalog = prepareCatalog(db, store);
    expected = [{ hash: catalog.hash, catalog }];
  } else if (values.page === "routing") {
    const routing = await prepareRouting(db, store, now);
    services = { service: routing.service, executor: routing.executor };
    expected = [{ hash: routing.hash, routing }];
  } else {
    services = { service: createLocalControlRoomService(store) };
    seedConsumptionCenter(db, { calls: 6_000, days: 90 }, now);
    configureConsumptionCenter(store, now);
    const [center, exported] = [consumptionCenter(store, filter, now), consumptionExport(store, filter, now)];
    const wrong = checkCenter(db, filter, center, exported);
    checks.push({ engine: "sqlite", variant: "dados", name: "indicadores conferidos com SQL", ok: !wrong.length, ...(wrong.length ? { detail: wrong.join(", ") } : {}) });
    expected = [{ hash: `#/consumption?${new URLSearchParams(filter as Record<string, string>)}`, consumption: { center, exported } }];
  }

  const running = await serve(join(temp, "ui"), createControlRoomApi(services));
  server = running.server;
  const targets: Array<[string, (profile: string) => Promise<Engine>]> = [
    ...(values["skip-browser"] ? [] : [["navegador", (profile: string) => openBrowser(findBrowser(values.browser as BrowserChoice), profile)] as [string, (profile: string) => Promise<Engine>]]),
    ...(values["skip-electron"] ? [] : [["electron", (profile: string) => openElectron(root, profile, running.origin)] as [string, (profile: string) => Promise<Engine>]])
  ];
  for (const [name, open] of targets) {
    let engine: Engine | undefined;
    try {
      const profile = join(temp, `perfil-${name}`);
      await mkdir(profile);
      engine = await open(profile);
      engines[engine.name] = engine.version;
      log(`Validando em ${engine.version}…`);
      await validate(engine, running.origin, output, expected);
    } catch (error) {
      checks.push({ engine: name, variant: "todas", name: "execução", ok: false, detail: failure(error) });
      log(`  FALHOU ${name}: ${failure(error)}`);
    } finally { await engine?.close(); }
  }
} finally {
  server?.close();
  server?.closeAllConnections();
  // The simulated agent still waits for a decision, and its end is recorded before the database closes.
  await endGoals?.();
  db?.close();
  store?.close();
  // The browser may take a moment to release its profile.
  await rm(temp, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 }).catch(() => console.error(`Apague a pasta temporária: ${temp}`));
}
const ok = checks.length > 0 && checks.every((item) => item.ok);
const report = { formatVersion: 1, ok, engines, output, checks };
await writeFile(join(output, "relatorio.json"), `${JSON.stringify(report, null, 2)}\n`);
if (values.json) console.log(JSON.stringify(report, null, 2));
else console.log(`${checks.filter((item) => item.ok).length} de ${checks.length} verificações aprovadas. Resultado: ${ok ? "OK" : "FALHOU"}\nCapturas e relatório: ${output}`);
if (!ok) process.exitCode = 1;
