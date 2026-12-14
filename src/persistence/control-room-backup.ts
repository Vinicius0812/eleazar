import { createHash, randomUUID } from "node:crypto";
import { constants, createReadStream, existsSync } from "node:fs";
import { copyFile, lstat, mkdir, mkdtemp, readFile, rename, rm, rmdir, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";

import Database from "better-sqlite3";

import { readPrivateImage, writePrivateImage, type PrivateImageRecord } from "./private-image-files.js";

const databaseName = "control-room.sqlite";
const manifestName = "manifest.json";
const formatVersion = 1;
const imageGroups = [
  { suffix: ".chat-images", query: "SELECT id, size_bytes AS size, sha256 FROM conversation_images" },
  { suffix: ".task-images", query: "SELECT image_id AS id, size_bytes AS size, sha256 FROM task_input_images" }
] as const;

interface Manifest { formatVersion: 1; createdAt: string; databaseSha256: string; attachments: number }
interface BackupResult { path: string; createdAt: string; attachments: number }

export async function createControlRoomBackup(source: string, directory: string): Promise<BackupResult> {
  await assertRegularFile(source);
  await mkdir(directory, { recursive: true, mode: 0o700 });
  if (!(await lstat(directory)).isDirectory()) throw new Error("A pasta de backups locais não é válida.");
  const staging = await mkdtemp(join(directory, ".pendente-"));
  const createdAt = new Date().toISOString();
  const path = join(directory, `backup-${createdAt.slice(0, 10)}-${randomUUID()}`);
  try {
    const copy = join(staging, databaseName);
    const live = new Database(source, { readonly: true, fileMustExist: true });
    try { await live.backup(copy); } finally { live.close(); }
    const snapshot = new Database(copy, { fileMustExist: true });
    try { snapshot.pragma("journal_mode = DELETE"); } finally { snapshot.close(); }
    const attachments = verifyDatabase(copy, source, copy);
    const manifest: Manifest = { formatVersion, createdAt, databaseSha256: await sha256(copy), attachments };
    await writeFile(join(staging, manifestName), JSON.stringify(manifest, null, 2) + "\n", { flag: "wx", mode: 0o600 });
    await rename(staging, path);
    return { path, createdAt, attachments };
  } catch (error) {
    await rm(staging, { recursive: true, force: true });
    throw error;
  }
}

export async function verifyControlRoomBackup(directory: string): Promise<BackupResult> {
  const { path, createdAt, attachments } = await verifiedBackup(directory);
  return { path, createdAt, attachments };
}

async function verifiedBackup(directory: string): Promise<BackupResult & { databaseSha256: string }> {
  const path = resolve(directory);
  if (!(await lstat(path)).isDirectory()) throw new Error("Abra uma pasta de backup local válida.");
  const manifestPath = join(path, manifestName);
  if ((await assertRegularFile(manifestPath)).size > 4096) throw new Error("Manifesto de backup inválido.");
  const manifest: unknown = JSON.parse(await readFile(manifestPath, "utf8"));
  if (!isManifest(manifest)) throw new Error("Versão ou manifesto de backup incompatível.");
  const database = join(path, databaseName);
  await assertRegularFile(database);
  if (await sha256(database) !== manifest.databaseSha256 || verifyDatabase(database, database) !== manifest.attachments) {
    throw new Error("O backup não confere com seu manifesto.");
  }
  return { path, createdAt: manifest.createdAt, attachments: manifest.attachments, databaseSha256: manifest.databaseSha256 };
}

export async function restoreControlRoomBackup(directory: string, target: string): Promise<{ path: string; attachments: number }> {
  const backup = await verifiedBackup(directory);
  const path = resolve(target);
  const source = join(backup.path, databaseName);
  const staging = await mkdtemp(join(dirname(path), ".eleazar-restauracao-"));
  try {
    const database = join(staging, databaseName);
    await copyFile(source, database, constants.COPYFILE_EXCL);
    if (await sha256(database) !== backup.databaseSha256 ||
        verifyDatabase(database, source, database) !== backup.attachments) throw new Error("O backup mudou durante a restauração.");
    await mkdir(path, { mode: 0o700 }); // atomic reservation, including against concurrent restores
    try { await rename(staging, join(path, ".eleazar")); }
    catch (error) {
      await rmdir(path).catch(() => undefined);
      throw error;
    }
    return { path, attachments: backup.attachments };
  } finally { await rm(staging, { recursive: true, force: true }); }
}

function verifyDatabase(database: string, sourceImages: string, copyImages?: string): number {
  if (["-wal", "-shm", "-journal"].some((suffix) => existsSync(database + suffix))) throw new Error("O backup contém arquivos SQLite auxiliares inesperados.");
  const db = new Database(database, { readonly: true, fileMustExist: true });
  try {
    db.pragma("trusted_schema = OFF");
    if (db.pragma("integrity_check", { simple: true }) !== "ok" || (db.pragma("foreign_key_check") as unknown[]).length) {
      throw new Error("A verificação de integridade do SQLite falhou.");
    }
    let count = 0;
    for (const { suffix, query } of imageGroups) {
      for (const record of db.prepare(query).iterate() as Iterable<PrivateImageRecord>) {
        const bytes = readPrivateImage(sourceImages + suffix, record);
        if (copyImages) writePrivateImage(copyImages + suffix, bytes, record.id);
        count++;
      }
    }
    return count;
  } finally { db.close(); }
}

async function assertRegularFile(path: string) {
  const info = await lstat(path);
  if (!info.isFile()) throw new Error("O backup exige arquivos locais regulares.");
  return info;
}

async function sha256(path: string): Promise<string> {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(path)) hash.update(chunk);
  return hash.digest("hex");
}

function isManifest(value: unknown): value is Manifest {
  if (!value || typeof value !== "object") return false;
  const item = value as Partial<Manifest>;
  return item.formatVersion === formatVersion && typeof item.createdAt === "string" && Number.isFinite(Date.parse(item.createdAt)) &&
    typeof item.databaseSha256 === "string" && /^[a-f0-9]{64}$/.test(item.databaseSha256) &&
    typeof item.attachments === "number" && Number.isSafeInteger(item.attachments) && item.attachments >= 0;
}
