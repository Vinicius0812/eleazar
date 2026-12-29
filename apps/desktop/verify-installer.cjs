// Offline check of the generated NSIS installer. It is only read as data by a local 7-Zip: never executed or installed.
const { spawnSync } = require("node:child_process");
const { createHash } = require("node:crypto");
const { closeSync, existsSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, readSync, rmSync, statSync } = require("node:fs");
const { tmpdir } = require("node:os");
const { join } = require("node:path");
const { crc32 } = require("node:zlib");

const required = ["Eleazar.exe", "resources\\app.asar", "resources\\runtime\\node.exe", "resources\\runtime\\backend.mjs",
  "resources\\runtime\\ui\\index.html", "resources\\runtime\\node_modules\\better-sqlite3\\build\\Release\\better_sqlite3.node"];

function check(condition, message) {
  if (!condition) throw Error(message);
}

/** Reads in blocks, so a file of hundreds of MB never sits in memory. */
function readBlocks(path, use) {
  const file = openSync(path, "r");
  const block = Buffer.allocUnsafe(1048576);
  try { for (let size; (size = readSync(file, block, 0, block.length, null)) > 0;) use(block.subarray(0, size)); }
  finally { closeSync(file); }
}

function sha256(path) {
  const hash = createHash("sha256");
  readBlocks(path, block => hash.update(block));
  return hash.digest("hex");
}

function fileCrc(path) {
  let value = 0;
  readBlocks(path, block => { value = crc32(block, value); });
  return value;
}

/** Files of `7z l -slt`: path → size and CRC. Folders are left out. */
function parseListing(text) {
  const files = new Map();
  const start = /^-{10}\r?$/m.exec(text);
  check(start, "A listagem do 7-Zip não foi reconhecida.");
  for (const block of text.slice(start.index + start[0].length).split(/\r?\n\s*\r?\n/)) {
    const field = name => new RegExp("^" + name + " = (.*?)\\r?$", "m").exec(block)?.[1];
    const path = field("Path");
    if (!path || field("Folder") === "+" || /^D/.test(field("Attributes") ?? "")) continue;
    const crc = field("CRC");
    files.set(path.replaceAll("/", "\\"), { size: Number(field("Size")), crc: crc ? parseInt(crc, 16) : null });
  }
  return files;
}

/** Files at the root of an app.asar. */
function readAsar(buffer) {
  const base = 8 + buffer.readUInt32LE(4);
  const { files } = JSON.parse(buffer.toString("utf8", 16, 16 + buffer.readUInt32LE(12)));
  return new Map(Object.entries(files).filter(([, item]) => item.offset !== undefined)
    .map(([name, item]) => [name, buffer.subarray(base + Number(item.offset), base + Number(item.offset) + item.size)]));
}

/** Facts of the executable header and version resource. `signed` tells only that a signature exists, not that it is valid. */
function readExecutable(buffer) {
  check(buffer.length > 64 && buffer.toString("latin1", 0, 2) === "MZ", "O instalador não é um executável do Windows.");
  const pe = buffer.readUInt32LE(60);
  check(pe + 200 < buffer.length && buffer.toString("latin1", pe, pe + 4) === "PE\0\0", "O cabeçalho do instalador está danificado.");
  const directories = pe + 24 + (buffer.readUInt16LE(pe + 24) === 0x20b ? 112 : 96);
  const versions = [];
  const name = Buffer.from("ProductVersion\0", "utf16le");
  for (let at = buffer.indexOf(name); at >= 0; at = buffer.indexOf(name, at + name.length)) {
    const value = /^\0*(\d+(?:\.\d+)+[\w.+-]*)\0/.exec(buffer.toString("utf16le", at + name.length, at + name.length + 128))?.[1];
    if (value) versions.push(value);
  }
  return { signed: buffer.readUInt32LE(directories + 4 * 8 + 4) > 0, versions };
}

/** Differences between the payload and the unpacked app that the smoke runs. Logs may be left there by a run. */
function comparePayload(files, unpacked) {
  const problems = [];
  const local = new Set(readdirSync(unpacked, { recursive: true, withFileTypes: true }).filter(item => item.isFile())
    .map(item => join(item.parentPath, item.name).slice(unpacked.length + 1).replaceAll("/", "\\")));
  for (const [path, { size, crc }] of files) {
    if (!local.delete(path)) { problems.push("só no instalador: " + path); continue; }
    const own = join(unpacked, ...path.split("\\"));
    if (statSync(own).size !== size || (size > 0 && fileCrc(own) !== crc)) problems.push("conteúdo diferente: " + path);
  }
  for (const path of local) if (!path.endsWith(".log")) problems.push("ausente no instalador: " + path);
  return problems;
}

/** `run(args)` calls 7-Zip and answers its output, or throws. `work` is an empty temporary folder. */
function verifyInstaller({ desktop, work, run, expectedHash }) {
  const { version, build } = JSON.parse(readFileSync(join(desktop, "package.json"), "utf8"));
  const name = build.nsis.artifactName.replace("${version}", version);
  const installer = join(desktop, "release", name);
  const unpacked = join(desktop, "release", "win-unpacked");
  check(existsSync(installer), "Instalador não encontrado: release/" + name + ". Gere o pacote antes.");
  check(existsSync(unpacked), "A pasta release/win-unpacked não foi encontrada. Gere o pacote antes.");
  const hash = sha256(installer);
  if (expectedHash) check(hash === expectedHash.toLowerCase(), "O SHA256 difere do informado. Encontrado: " + hash);

  const { signed, versions } = readExecutable(readFileSync(installer));
  check(versions.length && versions.every(item => item === version || item === version + ".0"),
    "A versão do instalador deveria ser " + version + ". Encontrada: " + (versions.join(", ") || "nenhuma") + ".");

  const outer = join(work, "installer"), inner = join(work, "payload");
  mkdirSync(outer);
  mkdirSync(inner);
  run(["t", installer]);
  run(["e", installer, "-o" + outer, "-r", "app-64.7z"]);
  const payload = join(outer, "app-64.7z");
  check(existsSync(payload), "O instalador não contém o pacote x64 do aplicativo.");
  run(["t", payload]);
  const files = parseListing(run(["l", "-slt", payload]));
  for (const path of required) check(files.has(path), "Arquivo obrigatório ausente no instalador: " + path);
  const problems = comparePayload(files, unpacked);
  check(!problems.length, "O instalador difere de release/win-unpacked (" + problems.length + "):\n" + problems.slice(0, 10).join("\n"));

  run(["e", payload, "-o" + inner, "resources\\app.asar"]);
  const app = readAsar(readFileSync(join(inner, "app.asar")));
  const packaged = JSON.parse(app.get("package.json")?.toString("utf8") ?? "{}").version;
  check(packaged === version, "A versão do aplicativo empacotado deveria ser " + version + ". Encontrada: " + (packaged ?? "nenhuma") + ".");
  for (const file of build.files) {
    check(app.get(file)?.equals(readFileSync(join(desktop, file))), "O instalador foi gerado com outra versão de " + file + ". Gere o pacote de novo.");
  }
  return { name, version, hash, signed, files: files.size };
}

/** 7-Zip that came with the packager, or the one installed on this computer. Plain 7za cannot read NSIS. */
function find7zip(desktop, env = process.env) {
  return [join(desktop, "node_modules/electron-winstaller/vendor/7z.exe"),
    ...(env.ProgramFiles ? [join(env.ProgramFiles, "7-Zip", "7z.exe")] : [])].find(path => existsSync(path));
}

function main(argv) {
  const [option, value, ...rest] = argv;
  check(!option || (option === "--sha256" && /^[0-9a-f]{64}$/i.test(value ?? "") && !rest.length), "Uso: verify-installer.cjs [--sha256 <hash>]");
  const tool = find7zip(__dirname);
  check(tool, "7-Zip local não encontrado: o instalador NÃO foi verificado. Execute npm ci --prefix apps/desktop.");
  const run = args => {
    const result = spawnSync(tool, [...args, "-y", "-bd", "-sccUTF-8"], { encoding: "utf8", windowsHide: true, timeout: 600000, maxBuffer: 67108864, stdio: ["ignore", "pipe", "pipe"] });
    if (result.error) throw result.error;
    check(result.status === 0, "O 7-Zip recusou o arquivo (" + args[0] + ", código " + result.status + "):\n" + (result.stderr + result.stdout).trim().slice(-1500));
    return result.stdout;
  };
  const work = mkdtempSync(join(tmpdir(), "eleazar-installer-"));
  try {
    const result = verifyInstaller({ desktop: __dirname, work, run, expectedHash: value });
    console.log("Instalador OK: " + result.name + ", versão " + result.version + ", " + result.files + " arquivos iguais aos de win-unpacked.");
    console.log("Assinatura digital: " + (result.signed ? "presente, não validada aqui." : "ausente."));
    console.log("SHA256: " + result.hash);
  } finally { rmSync(work, { recursive: true, force: true, maxRetries: 5 }); }
}

if (require.main === module) {
  try { main(process.argv.slice(2)); }
  catch (error) { console.error("Falha na verificação do instalador. " + error.message); process.exitCode = 1; }
}

module.exports = { comparePayload, parseListing, readAsar, readExecutable, verifyInstaller };
