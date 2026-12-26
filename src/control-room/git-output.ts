/**
 * Parsers of Git's `-z` output. Without `-z`, Git quotes names with accents or special characters, so the
 * same file would have one name in `status` and another in `diff`.
 */

/** Git's well-known empty tree: the base of a repository that has no commit yet. */
export const emptyTree = "4b825dc642cb6eb9a060e54bf8d69288fbee4904";

export type ExplorerChangeKind = "added" | "modified" | "deleted" | "renamed" | "untracked";

export function parseNameStatus(stdout: string): Array<{ path: string; previousPath: string | null; kind: ExplorerChangeKind }> {
  const parts = stdout.split("\0");
  const result: Array<{ path: string; previousPath: string | null; kind: ExplorerChangeKind }> = [];
  for (let index = 0; index < parts.length; index += 1) {
    const code = parts[index];
    if (!code) continue;
    const letter = code[0];
    if (letter === "R" || letter === "C") {
      const previousPath = parts[index + 1] ?? ""; const path = parts[index + 2] ?? "";
      index += 2;
      if (path) result.push({ path, previousPath: letter === "R" ? previousPath : null, kind: letter === "R" ? "renamed" : "added" });
      continue;
    }
    const path = parts[index + 1] ?? "";
    index += 1;
    if (!path) continue;
    result.push({ path, previousPath: null, kind: letter === "A" ? "added" : letter === "D" ? "deleted" : "modified" });
  }
  return result;
}

/** `--numstat -z`: `added\tremoved\tpath\0`, or `added\tremoved\t\0old\0new\0` for a rename. */
export function parseNumstat(stdout: string): Map<string, { additions: number | null; deletions: number | null }> {
  const parts = stdout.split("\0");
  const counts = new Map<string, { additions: number | null; deletions: number | null }>();
  for (let index = 0; index < parts.length; index += 1) {
    const entry = parts[index];
    if (!entry) continue;
    const [added, removed, ...rest] = entry.split("\t");
    let target = rest.join("\t"); // a name may contain a tab
    if (!target) { target = parts[index + 2] ?? ""; index += 2; }
    if (!target) continue;
    counts.set(target, { additions: count(added), deletions: count(removed) });
  }
  return counts;
}
function count(value: string | undefined): number | null { return value && /^\d+$/.test(value) ? Number(value) : null; }

/** `status --porcelain=v1 -z`: `XY path\0`, followed by `old\0` for a rename or copy. Returns the code of each path. */
export function parseStatus(stdout: string): Map<string, string> {
  const parts = stdout.split("\0");
  const codes = new Map<string, string>();
  for (let index = 0; index < parts.length; index += 1) {
    const entry = parts[index];
    if (!entry || entry.length < 4) continue;
    const code = entry.slice(0, 2);
    codes.set(entry.slice(3), code);
    if (/[RC]/.test(code)) {
      index += 1;
      const previous = parts[index];
      if (previous && code.includes("R")) codes.set(previous, "D ");
    }
  }
  return codes;
}
