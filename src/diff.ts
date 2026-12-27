import { diffArrays } from 'diff';

export interface DiffLine {
  type: 'context' | 'add' | 'del';
  text: string;
  oldLine: number;
  newLine: number;
}

export interface DiffHunk {
  header: string;
  lines: DiffLine[];
}

export interface DiffSummary {
  additions: number;
  deletions: number;
  hunks: DiffHunk[];
}

function splitLines(text: string): string[] {
  const lines = text.split('\n');
  if (lines.length > 0 && lines[lines.length - 1] === '') lines.pop();
  return lines;
}

export function computeDiff(oldText: string, newText: string): DiffSummary {
  const parts = diffArrays(splitLines(oldText), splitLines(newText));
  const ops: DiffLine[] = [];
  let oldLine = 1;
  let newLine = 1;
  let additions = 0;
  let deletions = 0;

  for (const part of parts) {
    for (const text of part.value) {
      if (part.added) {
        ops.push({ type: 'add', text, oldLine, newLine });
        additions++;
        newLine++;
      } else if (part.removed) {
        ops.push({ type: 'del', text, oldLine, newLine });
        deletions++;
        oldLine++;
      } else {
        ops.push({ type: 'context', text, oldLine, newLine });
        oldLine++;
        newLine++;
      }
    }
  }

  if (additions === 0 && deletions === 0) return { additions, deletions, hunks: [] };

  const context = 3;
  const changeIndices: number[] = [];
  ops.forEach((op, index) => {
    if (op.type !== 'context') changeIndices.push(index);
  });

  const ranges: Array<[number, number]> = [];
  for (const index of changeIndices) {
    const start = Math.max(0, index - context);
    const end = Math.min(ops.length, index + context + 1);
    const last = ranges[ranges.length - 1];
    if (last && start <= last[1]) last[1] = Math.max(last[1], end);
    else ranges.push([start, end]);
  }

  const hunks: DiffHunk[] = ranges.map(([start, end]) => {
    const lines = ops.slice(start, end);
    const oldCount = lines.filter((line) => line.type !== 'add').length;
    const newCount = lines.filter((line) => line.type !== 'del').length;
    const oldStart = oldCount === 0 ? Math.max(0, lines[0].oldLine - 1) : lines[0].oldLine;
    const newStart = newCount === 0 ? Math.max(0, lines[0].newLine - 1) : lines[0].newLine;
    return {
      header: `@@ -${oldStart},${oldCount} +${newStart},${newCount} @@`,
      lines,
    };
  });

  return { additions, deletions, hunks };
}
