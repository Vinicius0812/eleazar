const context = 3;
/** Above this many comparisons the changed block is shown as removed and added, which is still exact. */
const maxCells = 4_000_000;
const noNewline = "\n\\ No newline at end of file";

interface Row { mark: " " | "-" | "+"; text: string }

function linesOf(content: string | null): string[] {
  if (!content) return [];
  const lines = content.split("\n");
  const last = lines.pop()!;
  if (last) lines.push(last + noNewline);
  return lines;
}

function changedRows(before: string[], after: string[]): Row[] {
  const removed = (text: string): Row => ({ mark: "-", text });
  const added = (text: string): Row => ({ mark: "+", text });
  if (!before.length || !after.length || before.length * after.length > maxCells) return [...before.map(removed), ...after.map(added)];
  // Longest common subsequence, from the end. Its length fits in 16 bits because of the cell limit.
  const width = after.length + 1;
  const common = new Uint16Array((before.length + 1) * width);
  for (let i = before.length - 1; i >= 0; i -= 1) {
    for (let j = after.length - 1; j >= 0; j -= 1) {
      common[i * width + j] = before[i] === after[j] ? common[(i + 1) * width + j + 1]! + 1 : Math.max(common[(i + 1) * width + j]!, common[i * width + j + 1]!);
    }
  }
  const rows: Row[] = [];
  let i = 0;
  let j = 0;
  while (i < before.length && j < after.length) {
    if (before[i] === after[j]) { rows.push({ mark: " ", text: before[i]! }); i += 1; j += 1; }
    else if (common[(i + 1) * width + j]! >= common[i * width + j + 1]!) rows.push(removed(before[i++]!));
    else rows.push(added(after[j++]!));
  }
  return [...rows, ...before.slice(i).map(removed), ...after.slice(j).map(added)];
}

/** Unified diff of two known contents, without Git: null means the file does not exist. Empty when nothing changed. */
export function unifiedDiff(path: string, before: string | null, after: string | null): string {
  if (before === after) return "";
  const a = linesOf(before);
  const b = linesOf(after);
  let start = 0;
  while (start < a.length && start < b.length && a[start] === b[start]) start += 1;
  let endA = a.length;
  let endB = b.length;
  while (endA > start && endB > start && a[endA - 1] === b[endB - 1]) { endA -= 1; endB -= 1; }
  const same = (text: string): Row => ({ mark: " ", text });
  const rows = [...a.slice(0, start).map(same), ...changedRows(a.slice(start, endA), b.slice(start, endB)), ...a.slice(endA).map(same)];

  const hunks: Array<{ from: number; to: number }> = [];
  for (const [index, row] of rows.entries()) {
    if (row.mark === " ") continue;
    const last = hunks.at(-1);
    const from = Math.max(0, index - context);
    const to = Math.min(rows.length, index + context + 1);
    if (last && from <= last.to) last.to = to;
    else hunks.push({ from, to });
  }
  const output = [`diff --git a/${path} b/${path}`, ...(before === null ? ["new file"] : after === null ? ["deleted file"] : []),
    `--- ${before === null ? "/dev/null" : `a/${path}`}`, `+++ ${after === null ? "/dev/null" : `b/${path}`}`];
  let position = 0;
  let oldLine = 0;
  let newLine = 0;
  const advance = (to: number) => {
    for (; position < to; position += 1) {
      if (rows[position]!.mark !== "+") oldLine += 1;
      if (rows[position]!.mark !== "-") newLine += 1;
    }
  };
  for (const { from, to } of hunks) {
    advance(from);
    const [oldStart, newStart] = [oldLine, newLine];
    advance(to);
    const range = (first: number, last: number) => `${last > first ? first + 1 : first},${last - first}`;
    output.push(`@@ -${range(oldStart, oldLine)} +${range(newStart, newLine)} @@`, ...rows.slice(from, to).map((row) => row.mark + row.text));
  }
  return output.join("\n") + "\n";
}
