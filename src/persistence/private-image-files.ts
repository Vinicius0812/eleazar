import { createHash, randomUUID } from "node:crypto";
import { closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync, readdirSync, readSync, unlinkSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";

export interface PrivateImageRecord { id: string; size: number; sha256: string }

const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
const maxSize = 4 * 1024 * 1024;
const digest = (bytes: Buffer): string => createHash("sha256").update(bytes).digest("hex");
const filePath = (directory: string, id: string): string => {
  if (!uuid.test(id)) throw new Error("Identificador de imagem local inválido.");
  return resolve(directory, id);
};

function ensureDirectory(directory: string): void {
  const info = lstatSync(directory);
  if (!info.isDirectory() || info.isSymbolicLink()) throw new Error("A pasta de imagens locais não é válida.");
}

function isMissing(error: unknown): boolean { return (error as NodeJS.ErrnoException | null)?.code === "ENOENT"; }

export function writePrivateImage(directory: string, bytes: Buffer, id: string = randomUUID()): PrivateImageRecord {
  if (!bytes.length || bytes.length > maxSize) throw new Error("Tamanho de imagem local inválido.");
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  ensureDirectory(directory);
  const path = filePath(directory, id);
  const fd = openSync(path, "wx", 0o600);
  try {
    try { writeFileSync(fd, bytes); }
    finally { closeSync(fd); }
  } catch (error) {
    try { removePrivateImage(directory, id); } catch { /* preserve the write error */ }
    throw error;
  }
  return { id, size: bytes.length, sha256: digest(bytes) };
}

export function readPrivateImage(directory: string, record: PrivateImageRecord): Buffer {
  if (!Number.isInteger(record.size) || record.size < 1 || record.size > maxSize || !/^[a-f0-9]{64}$/.test(record.sha256)) {
    throw new Error("Metadados de imagem local inválidos.");
  }
  try {
    ensureDirectory(directory);
    const path = filePath(directory, record.id);
    if (!lstatSync(path).isFile()) throw new Error("Arquivo inválido.");
    const fd = openSync(path, constants.O_RDONLY | (process.platform === "win32" ? 0 : constants.O_NOFOLLOW));
    try {
      const stat = fstatSync(fd);
      if (!stat.isFile() || stat.size !== record.size) throw new Error("Tamanho inesperado.");
      const buffer = Buffer.alloc(record.size + 1);
      let read = 0;
      while (read < buffer.length) {
        const count = readSync(fd, buffer, read, buffer.length - read, read);
        if (!count) break;
        read += count;
      }
      const bytes = buffer.subarray(0, read);
      if (read !== record.size || digest(bytes) !== record.sha256) throw new Error("Conteúdo alterado.");
      return bytes;
    } finally { closeSync(fd); }
  } catch {
    throw new Error("Uma imagem local não pôde ser lida ou foi alterada. Nenhum anexo será substituído automaticamente.");
  }
}

export function removePrivateImage(directory: string, id: string): void {
  try {
    ensureDirectory(directory);
    unlinkSync(filePath(directory, id));
  } catch (error) {
    if (!isMissing(error)) throw error;
  }
}

/** Caller must hold the database's immediate write lock while testing references. */
export function prunePrivateImages(directory: string, isReferenced: (id: string) => boolean): void {
  let names: string[];
  try {
    ensureDirectory(directory);
    names = readdirSync(directory);
  } catch (error) {
    if (isMissing(error)) return;
    throw error;
  }
  for (const id of names) {
    if (!uuid.test(id) || isReferenced(id)) continue;
    try {
      if (lstatSync(filePath(directory, id)).isFile()) removePrivateImage(directory, id);
    } catch (error) { if (!isMissing(error)) throw error; }
  }
}
