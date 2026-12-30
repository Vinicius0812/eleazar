import { spawn, type ChildProcess } from "node:child_process";
import { existsSync } from "node:fs";
import { basename, join } from "node:path";
import type { Readable, Writable } from "node:stream";

/** The few DevTools commands of the validation, over a pipe (Edge and Chrome) or IPC (Electron). No debugging port is opened. */
export interface Engine {
  name: string;
  version: string;
  send<T = unknown>(method: string, params?: object): Promise<T>;
  on(listener: (method: string, params: Record<string, unknown>) => void): void;
  close(): Promise<void>;
}
interface Reply { id?: number; method?: string; params?: Record<string, unknown>; result?: unknown; error?: { message: string }; sessionId?: string }

const commandTimeout = 60_000;
/** Paths and system names only: tokens and keys of the operator's environment never reach the browsers. */
const inherited = ["SystemRoot", "windir", "SystemDrive", "ComSpec", "PATH", "PATHEXT", "TEMP", "TMP", "USERPROFILE", "HOMEDRIVE", "HOMEPATH", "APPDATA", "LOCALAPPDATA", "ProgramData", "ProgramFiles", "ProgramFiles(x86)",
  "ProgramW6432", "NUMBER_OF_PROCESSORS", "PROCESSOR_ARCHITECTURE", "OS"];
const cleanEnv = () => Object.fromEntries(inherited.flatMap((name) => process.env[name] === undefined ? [] : [[name, process.env[name]!]]));

function connect(child: ChildProcess, write: (message: object) => void) {
  const waiting = new Map<number, { resolve(value: unknown): void; reject(error: Error): void }>();
  const listeners: Array<(method: string, params: Record<string, unknown>) => void> = [];
  let [nextId, errors, ended] = [0, "", null as Error | null];
  child.stderr?.setEncoding("utf8").on("data", (text: string) => { errors = (errors + text).slice(-4_000); });
  const end = (reason: string) => {
    ended ??= new Error(`${reason}${errors.trim() ? `\n${errors.trim()}` : ""}`);
    for (const { reject } of waiting.values()) reject(ended);
    waiting.clear();
  };
  child.once("error", (error) => end(`Não foi possível abrir o navegador: ${error.message}`));
  child.once("exit", (code, signal) => end(`O navegador encerrou (${signal ?? `código ${code}`}).`));
  const receive = ({ id, method, params, result, error }: Reply) => {
    if (id === undefined) { if (method) for (const listener of listeners) listener(method, params ?? {}); return; }
    const call = waiting.get(id);
    waiting.delete(id);
    if (error) call?.reject(new Error(error.message)); else call?.resolve(result);
  };
  const send = <T>(method: string, params: object = {}, sessionId?: string) => new Promise<T>((resolve, reject) => {
    if (ended) return reject(ended);
    const id = nextId += 1;
    const timer = setTimeout(() => { waiting.delete(id); reject(new Error(`Sem resposta para ${method} em ${commandTimeout / 1_000} s.`)); }, commandTimeout);
    waiting.set(id, { resolve: (value) => { clearTimeout(timer); resolve(value as T); }, reject: (error) => { clearTimeout(timer); reject(error); } });
    write({ id, method, params, ...(sessionId ? { sessionId } : {}) });
  });
  return { receive, send, listeners };
}

async function finish(child: ChildProcess, ask: () => void): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null || child.pid === undefined) return;
  await new Promise<void>((resolve) => {
    const timer = setTimeout(() => child.kill(), 5_000);
    child.once("exit", () => { clearTimeout(timer); resolve(); });
    try { ask(); } catch { child.kill(); }
  });
}

export type BrowserChoice = "auto" | "edge" | "chrome";
export function findBrowser(choice: BrowserChoice): string {
  const paths = { edge: "Microsoft/Edge/Application/msedge.exe", chrome: "Google/Chrome/Application/chrome.exe" };
  const roots = ["ProgramFiles(x86)", "ProgramFiles", "LOCALAPPDATA"].flatMap((name) => process.env[name] ?? []);
  for (const name of choice === "auto" ? ["edge", "chrome"] as const : [choice]) {
    const found = roots.map((root) => join(root, paths[name])).find((path) => existsSync(path));
    if (found) return found;
  }
  throw new Error(choice === "auto" ? "Nem o Edge nem o Chrome foram encontrados." : `O navegador ${choice} não foi encontrado.`);
}

/** Headless, with an empty profile of its own and every name other than 127.0.0.1 unresolvable. */
export async function openBrowser(executable: string, profile: string): Promise<Engine> {
  const child = spawn(executable, ["--headless=new", "--remote-debugging-pipe", `--user-data-dir=${profile}`, "--no-first-run", "--no-default-browser-check", "--disable-background-networking",
    "--disable-component-update", "--disable-default-apps", "--disable-extensions", "--disable-sync", "--disable-domain-reliability", "--metrics-recording-only", "--hide-scrollbars",
    "--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1", "about:blank"], { env: cleanEnv(), windowsHide: true, stdio: ["ignore", "ignore", "pipe", "pipe", "pipe"] });
  const [input, output] = [child.stdio[3] as Writable, child.stdio[4] as Readable];
  // The end of the process is what reports a broken pipe.
  input.on("error", () => undefined);
  output.on("error", () => undefined);
  const link = connect(child, (message) => { input.write(`${JSON.stringify(message)}\0`); });
  let pending: Buffer[] = [];
  output.on("data", (chunk: Buffer) => {
    let start = 0;
    for (let at = chunk.indexOf(0); at !== -1; at = chunk.indexOf(0, start)) {
      link.receive(JSON.parse(Buffer.concat([...pending, chunk.subarray(start, at)]).toString("utf8")) as Reply);
      pending = [];
      start = at + 1;
    }
    if (start < chunk.length) pending.push(chunk.subarray(start));
  });
  const close = () => finish(child, () => { link.send("Browser.close").catch(() => undefined); });
  try {
    const { product } = await link.send<{ product: string }>("Browser.getVersion");
    const { targetId } = await link.send<{ targetId: string }>("Target.createTarget", { url: "about:blank" });
    const { sessionId } = await link.send<{ sessionId: string }>("Target.attachToTarget", { targetId, flatten: true });
    return { name: basename(executable, ".exe") === "msedge" ? "edge" : "chrome", version: product, close, on: (listener) => { link.listeners.push(listener); },
      send: (method, params) => link.send(method, params, sessionId) };
  } catch (error) { await close(); throw error; }
}

export async function openElectron(root: string, profile: string, origin: string): Promise<Engine> {
  const executable = join(root, "apps/desktop/node_modules/electron/dist/electron.exe");
  if (!existsSync(executable)) throw new Error("O Electron local não foi encontrado. Execute npm --prefix apps/desktop ci.");
  const child = spawn(executable, [join(root, "scripts/consumption-ui-electron.cjs"), profile, origin], { env: cleanEnv(), stdio: ["ignore", "ignore", "pipe", "ipc"] });
  const link = connect(child, (message) => { child.send(message, (error) => { if (error) child.kill(); }); });
  child.on("message", (message) => link.receive(message as Reply));
  const close = () => finish(child, () => { child.disconnect(); });
  try {
    const version = await new Promise<string>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("O Electron não ficou pronto em 60 s.")), commandTimeout);
      const settle = (done: () => void) => { clearTimeout(timer); done(); };
      link.listeners.push((method, params) => { if (method === "ready") settle(() => resolve(String(params.version))); });
      child.once("error", (error) => settle(() => reject(error)));
      child.once("exit", (code) => settle(() => reject(new Error(`O Electron encerrou com o código ${code} antes de ficar pronto.`))));
    });
    return { name: "electron", version, close, on: (listener) => { link.listeners.push(listener); }, send: (method, params) => link.send(method, params) };
  } catch (error) { await close(); throw error; }
}
