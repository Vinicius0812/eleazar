import { createHash } from "node:crypto";
import { closeSync, constants, fstatSync, lstatSync, openSync, readSync } from "node:fs";
import { join } from "node:path";

import type { AgentProposedChange } from "../core/contracts.js";

/** Bytes. A larger file or result is not verifiable, so its write is not approved. */
export const maxVerifiedBytes = 2 * 1024 * 1024;

/** One file at one moment. `hash` compares it; the text is null when the file is absent or is not UTF-8. */
export interface FileState { hash: string; exists: boolean; text: string | null }

export const hashOf = (content: string | Buffer) => createHash("sha256").update(content).digest("hex");
const lf = (text: string) => text.replaceAll("\r\n", "\n");
const crlf = (text: string) => lf(text).replaceAll("\n", "\r\n");
const bom = "\uFEFF";

/** No links on the way, and an existing file with a single name. What is missing would be created below a checked folder. */
export function plainPath(root: string, local: string): boolean {
  let current = root;
  const parts = local.split("/");
  for (const [index, part] of parts.entries()) {
    current = join(current, part);
    const info = lstatSync(current, { throwIfNoEntry: false });
    if (!info) return true;
    if (index < parts.length - 1 ? !info.isDirectory() : !info.isFile() || info.nlink !== 1) return false;
  }
  return true;
}

/** Reads a path the caller already accepted. Null when it cannot be proven that the bytes are of that plain file. */
export function readState(root: string, local: string): FileState | null {
  let handle: number | undefined;
  try {
    if (!plainPath(root, local)) return null;
    const path = join(root, ...local.split("/"));
    const named = lstatSync(path, { bigint: true, throwIfNoEntry: false });
    if (!named) return { hash: "ausente", exists: false, text: null };
    if (!named.isFile() || named.size > BigInt(maxVerifiedBytes)) return null;
    handle = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
    const opened = fstatSync(handle, { bigint: true });
    // Before any byte is read: the open file is the one that was checked, and not one that a link put in its place.
    if (!opened.isFile() || opened.nlink !== 1n || opened.ino !== named.ino || opened.birthtimeNs !== named.birthtimeNs || opened.size !== named.size) return null;
    const bytes = Buffer.alloc(Number(opened.size));
    let length = 0;
    while (length < bytes.length) {
      const count = readSync(handle, bytes, length, bytes.length - length, length);
      if (!count) return null;
      length += count;
    }
    const after = fstatSync(handle, { bigint: true });
    if (after.size !== opened.size || after.mtimeNs !== opened.mtimeNs || !plainPath(root, local)) return null;
    let text: string | null = null;
    try { text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes); } catch { /* not a text the host can compare */ }
    return { hash: hashOf(bytes), exists: true, text };
  } catch { return null; } finally {
    if (handle !== undefined) closeSync(handle);
  }
}

/**
 * Hashes of every file that Claude's Edit/Write may leave when it applies exactly this change to this state. More than one,
 * because the CLI chooses the line endings by itself. Null when the result cannot be predicted.
 */
export function authorizedResults({ exists, text }: FileState, change: AgentProposedChange): string[] | null {
  if (exists && text === null) return null;
  const results = change.before === null ? written(text, change.after) : text === null ? null : edited(text, change as AgentProposedChange & { before: string });
  if (!results || results.some((result) => Buffer.byteLength(result) > maxVerifiedBytes)) return null;
  return [...new Set(results.map(hashOf))];
}

function written(base: string | null, after: string): string[] {
  const results = [after, lf(after), crlf(after)];
  return base?.startsWith(bom) && !after.startsWith(bom) ? [...results, ...results.map((text) => bom + text)] : results;
}

function edited(base: string, { before, after, replaceAll }: AgentProposedChange & { before: string }): string[] | null {
  // The tool searches in a copy with LF, and then writes the whole file with the line endings it had.
  const source = lf(base);
  const old = lf(before);
  // An empty search only fills an empty file.
  if (!old) return source.trim() ? null : written(base, after);
  const found = source.split(old).length - 1;
  // Without an exact and unambiguous match the tool fails, or guesses similar quotes.
  if (!found || (found > 1 && !replaceAll) || old === lf(after)) return null;
  const apply = (target: string) => replaceAll ? source.split(target).join(after) : source.replace(target, () => after);
  const results = [apply(old)];
  // Removing a line also removes its line break.
  if (!after && !old.endsWith("\n") && source.includes(`${old}\n`)) results.push(apply(`${old}\n`));
  const windows = base.includes("\r\n");
  const unix = source.length > 0 && /(?<!\r)\n/.test(base);
  // A file with both kinds ends with only one of them.
  return results.flatMap((text) => !windows ? [text, lf(text)] : unix ? [lf(text), crlf(text)] : [crlf(text)]);
}
