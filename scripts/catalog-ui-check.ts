import type Database from "better-sqlite3";

import { SkillCatalog } from "../src/core/skill-catalog.js";
import type { SqliteControlRoomStore } from "../src/persistence/sqlite-control-room-store.js";
import type { PageCheck, PageDriver } from "./goals-ui-check.js";

/** The only request besides reading: the preview of an import, which changes nothing. */
export const catalogPosts = /^\/api\/control-room\/catalog\/import\/preview$/;
export const catalogReady = `/Usada por 2 agentes/.test(document.querySelector('[aria-label="Skills cadastradas"]')?.textContent ?? "")`;

/** Synthetic catalog in the temporary database: one shared skill, one with a long name and one without agents. */
export function prepareCatalog(db: Database.Database, store: SqliteControlRoomStore) {
  const catalog = new SkillCatalog(store);
  const shared = catalog.createSkill({ name: "revisao-sintetica", description: "Revisão de exemplo", content: "# Revisão\n\nConfira os riscos." });
  const long = catalog.createSkill({ name: `nome-longo-${"sintetico".repeat(8)}`, description: "Nome sem espaços", content: "# Nome longo" });
  catalog.createSkill({ name: "sem-uso", content: "# Sem uso" });
  catalog.createAgent({ name: "Revisor sintético", role: "Revisa", skillIds: [shared.id, long.id] });
  catalog.createAgent({ name: "Implementador sintético", role: "Implementa", skillIds: [shared.id] });
  const version = () => db.pragma("data_version", { simple: true });
  const before = version();
  return { hash: "#/skills", traces: () => version() === before ? [] : ["o banco mudou"] };
}

const keys = { Enter: [13, "\r"], ArrowDown: [40, ""] } as const;
async function press(page: PageDriver, name: keyof typeof keys): Promise<void> {
  const [windowsVirtualKeyCode, text] = keys[name];
  const event = { key: name, code: name, windowsVirtualKeyCode };
  await page.send("Input.dispatchKeyEvent", { type: text ? "keyDown" : "rawKeyDown", ...event, ...(text ? { text, unmodifiedText: text } : {}) });
  await page.send("Input.dispatchKeyEvent", { type: "keyUp", ...event });
}

// Plain text, because functions compiled by tsx carry helpers that do not exist in the page.
const list = `document.querySelector('[aria-label="Skills cadastradas"]')`;
const button = (text: string) => `[...document.querySelectorAll("button")].find((item) => item.textContent.trim() === ${JSON.stringify(text)})`;
const editing = (name: string) => `Boolean(document.querySelector('form[aria-label="Editar ${name}"]'))`;

/** Ends on the skill, with its impact on screen, for the checks every page goes through. */
export async function inspectCatalog(page: PageDriver): Promise<PageCheck[]> {
  const checks: PageCheck[] = [];
  const expect = async (name: string, expression: string) => { checks.push({ name, problems: await page.evaluate<boolean>(expression) ? [] : ["não confere"] }); };
  // The window of the validation never has the focus of the system.
  await page.send("Emulation.setFocusEmulationEnabled", { enabled: true });

  await page.evaluate(`document.querySelector('[aria-label="Filtrar por uso"]').focus()`);
  await press(page, "Enter");
  await press(page, "ArrowDown");
  await press(page, "ArrowDown");
  checks.push({ name: "captura do filtro", problems: [await page.capture("filtro")].filter(Boolean) });
  await press(page, "Enter");
  await page.waitFor(`${list}.children.length === 1`, "filtro por uso");
  await expect("filtro sem agentes pelo teclado", `${list}.textContent.includes("sem-uso")`);
  await press(page, "Enter");
  await page.waitFor(`document.querySelector('[role="option"]') !== null`, "opções do filtro");
  await page.evaluate(`document.querySelector('[role="option"][data-value="all"]').click()`);
  await page.waitFor(`${list}.children.length === 3`, "todas as skills");

  await page.evaluate(`[...${list}.querySelectorAll("button")].find((item) => item.textContent.includes("revisao-sintetica")).click()`);
  await page.waitFor(editing("revisao-sintetica"), "editor da skill");
  await expect("impacto antes da edição", `document.querySelectorAll('[aria-label="Agentes que usam esta skill"] a').length === 2`);
  const question = await page.evaluate<string>(`(() => { const original = window.confirm; let text = ""; window.confirm = (value) => { text = value; return false; };
    try { ${button("Excluir")}.click(); } finally { window.confirm = original; } return text; })()`);
  checks.push({ name: "aviso de exclusão com os agentes", problems: ["Revisor sintético", "Implementador sintético", "histórico"].filter((text) => !question.includes(text)).map((text) => `sem "${text}"`) });
  await expect("exclusão cancelada mantém o editor", editing("revisao-sintetica"));

  await page.evaluate(`${button("Importar")}.click()`);
  await page.waitFor(`Boolean(${button("Entendi, escolher arquivos")})`, "importação");
  await page.evaluate(`${button("Entendi, escolher arquivos")}.click()`);
  await page.waitFor(`Boolean(document.querySelector('[aria-label="Arquivos ou .zip do catálogo"]'))`, "campo de arquivos");
  // The confirmation is answered inside the page and never leaves it; the server would refuse it anyway.
  await page.evaluate(`(() => { const original = window.fetch; window.catalogImports = [];
    window.fetch = (input, init) => { if (!new URL(input, location.href).pathname.endsWith("/catalog/import")) return original(input, init);
      window.catalogImports.push(JSON.parse(init.body));
      const text = "Simulação: o catálogo mudou desde a prévia."; return Promise.resolve(new Response(JSON.stringify({ error: text, message: text }), { status: 409, headers: { "content-type": "application/json" } })); }; })()`);
  await page.evaluate(`(() => { const input = document.querySelector('[aria-label="Arquivos ou .zip do catálogo"]'); const data = new DataTransfer();
    Object.defineProperty(File.prototype, "webkitRelativePath", { configurable: true, get() { return (this.name === "SKILL.md" ? "catalogo/skills/revisao-sintetica/" : "catalogo/agents/") + this.name; } });
    data.items.add(new File(["---\\nname: revisao-sintetica\\n---\\nOutro texto.\\n\\nSERVICE_TOKEN=valor-sintetico-123"], "SKILL.md", { type: "text/markdown" }));
    data.items.add(new File([JSON.stringify({ name: "Revisor sintético", role: "Revisa com calma", skills: ["revisao-sintetica"] })], "revisor.json", { type: "application/json" }));
    input.files = data.files; input.dispatchEvent(new Event("change", { bubbles: true })); })()`);
  await page.waitFor(`document.querySelectorAll('input[name="conflicts"]').length === 3`, "prévia com conflito");
  await page.evaluate(`document.querySelectorAll('input[name="conflicts"]')[1].click()`);
  await page.waitFor(`/Substituir muda as skills que 2 agente/.test(document.querySelector(".catalog-import").textContent)`, "aviso de substituição");
  await expect("importação dentro da tela", `(() => { const box = document.querySelector(".catalog-import").getBoundingClientRect(); return box.left >= 0 && box.right <= document.documentElement.clientWidth + 1; })()`);
  checks.push({ name: "captura da importação", problems: [await page.capture("importacao")].filter(Boolean) });

  const summary = `document.querySelector('[aria-label="Resumo dos efeitos"]').textContent`;
  await page.evaluate(`document.querySelector('input[name="decision-skill:0"]').closest("fieldset").querySelectorAll("input")[2].click()`);
  await page.waitFor(`${summary}.includes("usará as skills: revisao-sintetica (importada)")`, "decisão individual com o agente ligado à cópia");
  await expect("escolha geral mantida no agente", `document.querySelectorAll('input[name="decision-agent:0"]')[1].checked`);
  await page.evaluate(`document.querySelectorAll(".catalog-diff").forEach((item) => { item.open = true; }); document.querySelector(".catalog-diff").scrollIntoView()`);
  await expect("diferenças com o atual e o importado", `(() => { const text = document.querySelector(".catalog-diff").textContent; return text.includes("− Confira os riscos.") && text.includes("+ Outro texto."); })()`);
  await expect("segredo omitido", `!document.body.textContent.includes("valor-sintetico-123") && document.querySelector(".catalog-diff").textContent.includes("[omitido]")`);
  await expect("diferenças dentro da tela", `[...document.querySelectorAll(".catalog-diff pre")].every((item) => { const box = item.getBoundingClientRect(); return box.width > 0 && box.left >= 0 && box.right <= document.documentElement.clientWidth + 1; })`);
  checks.push({ name: "captura das diferenças", problems: [await page.capture("diferencas")].filter(Boolean) });
  await page.evaluate(`${button("Importar 2 item(ns)")}.click()`);
  await page.waitFor(`Boolean(${button("Atualizar prévia")})`, "recusa da prévia obsoleta");
  await expect("confirmação com a revisão e as decisões", `(() => { const [sent, ...others] = window.catalogImports; return !others.length && Boolean(sent.revision) && sent.conflicts === "replace" && JSON.stringify(sent.decisions) === '{"skill:0":"duplicate"}'; })()`);
  await expect("prévia obsoleta não pode ser confirmada", `${button("Importar 2 item(ns)")}.disabled`);
  await page.evaluate(`${button("Atualizar prévia")}.click()`);
  await page.waitFor(`document.querySelectorAll('input[name="conflicts"]')[0]?.checked === true && !document.querySelector('dialog [role="alert"]')`, "nova prévia sem mudança escolhida");
  await page.evaluate(`${button("Cancelar")}.click()`);
  await page.waitFor(`!document.querySelector(".catalog-import")`, "importação cancelada");

  const write = (value: string) => `(() => { const field = document.querySelector(".catalog-content"); Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value").set.call(field, ${value}); field.dispatchEvent(new Event("input", { bubbles: true })); })()`;
  await page.evaluate(`(() => { window.catalogConfirm = window.confirm; window.catalogQuestions = 0; window.confirm = () => { window.catalogQuestions += 1; return false; }; window.catalogText = document.querySelector(".catalog-content").value; })()`);
  await page.evaluate(write(`window.catalogText + " rascunho"`));
  await page.evaluate(`[...${list}.querySelectorAll("button")].find((item) => item.textContent.includes("sem-uso")).click()`);
  await page.evaluate(`location.hash = "#/agents"`);
  await page.waitFor(`window.catalogQuestions === 2 && location.hash.startsWith("#/skills")`, "saída recusada");
  await expect("rascunho mantido ao recusar a saída", `${editing("revisao-sintetica")} && document.querySelector(".catalog-content").value.endsWith(" rascunho")`);
  // Nothing is left unsaved, or the next address would wait for an answer.
  await page.evaluate(write("window.catalogText"));
  await page.evaluate(`window.confirm = window.catalogConfirm`);

  await page.evaluate(`document.querySelector('[aria-label="Agentes que usam esta skill"] a').focus()`);
  await press(page, "Enter");
  await page.waitFor(`location.hash.startsWith("#/agents/") && document.activeElement?.matches(".catalog-form h2")`, "agente aberto com o foco no título");
  await expect("agente aberto é o do vínculo", `document.activeElement.textContent.includes("sintético")`);
  checks.push({ name: "captura do agente", problems: [await page.capture("agente")].filter(Boolean) });
  await page.evaluate("history.back()");
  await page.waitFor(`${editing("revisao-sintetica")} && ${catalogReady}`, "volta à skill");
  return checks;
}
