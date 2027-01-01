/** One line of a comparison. `gap` stands for unchanged lines left out, or for the end of a long comparison. */
export interface DiffLine { kind: "same" | "removed" | "added" | "gap"; text: string; }

/** Lines compared one by one; past this the changed part is shown as one block removed and one added. */
const maxCells = 250_000;
const contextLines = 3;
const maxLines = 400;

/** Readable comparison by line, with some context around each change. Works on text only: nothing is interpreted. */
export function diffLines(before: string, after: string): DiffLine[] {
  const a = linesOf(before);
  const b = linesOf(after);
  let start = 0;
  while (start < a.length && start < b.length && a[start] === b[start]) start += 1;
  let end = 0;
  while (end < a.length - start && end < b.length - start && a[a.length - 1 - end] === b[b.length - 1 - end]) end += 1;
  const same = (text: string): DiffLine => ({ kind: "same", text });
  return summarize([
    ...a.slice(0, start).map(same),
    ...changed(a.slice(start, a.length - end), b.slice(start, b.length - end)),
    ...a.slice(a.length - end).map(same),
  ]);
}

function linesOf(text: string): string[] { return text ? text.split(/\r?\n/) : []; }

function changed(a: readonly string[], b: readonly string[]): DiffLine[] {
  const removed = (text: string): DiffLine => ({ kind: "removed", text });
  const added = (text: string): DiffLine => ({ kind: "added", text });
  if (!a.length || !b.length || a.length * b.length > maxCells) return [...a.map(removed), ...b.map(added)];
  // Length of the longest common subsequence of the lines from (i, j) on.
  const width = b.length + 1;
  const common = new Uint32Array((a.length + 1) * width);
  for (let i = a.length - 1; i >= 0; i -= 1) {
    for (let j = b.length - 1; j >= 0; j -= 1) {
      common[i * width + j] = a[i] === b[j] ? common[(i + 1) * width + j + 1]! + 1 : Math.max(common[(i + 1) * width + j]!, common[i * width + j + 1]!);
    }
  }
  const lines: DiffLine[] = [];
  let i = 0;
  let j = 0;
  while (i < a.length && j < b.length) {
    if (a[i] === b[j]) { lines.push({ kind: "same", text: a[i]! }); i += 1; j += 1; }
    else if (common[(i + 1) * width + j]! >= common[i * width + j + 1]!) { lines.push(removed(a[i]!)); i += 1; }
    else { lines.push(added(b[j]!)); j += 1; }
  }
  return [...lines, ...a.slice(i).map(removed), ...b.slice(j).map(added)];
}

/** Keeps the changes and their context. Without any change there is nothing to show. */
function summarize(lines: readonly DiffLine[]): DiffLine[] {
  const keep = new Uint8Array(lines.length);
  lines.forEach((line, index) => {
    if (line.kind !== "same") keep.fill(1, Math.max(0, index - contextLines), index + contextLines + 1);
  });
  const shown: DiffLine[] = [];
  let hidden = 0;
  const flush = () => { if (hidden) shown.push({ kind: "gap", text: `${hidden} linha(s) sem mudança` }); hidden = 0; };
  lines.forEach((line, index) => {
    if (keep[index]) { flush(); shown.push(line); } else hidden += 1;
  });
  if (!shown.length) return [];
  flush();
  return shown.length <= maxLines ? shown : [...shown.slice(0, maxLines), { kind: "gap", text: `Comparação longa: mais ${shown.length - maxLines} linha(s) não exibida(s)` }];
}
