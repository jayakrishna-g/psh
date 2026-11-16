/**
 * Line diffs for file-edit tool calls, rendered inline under the tool row.
 *
 * An edit call carries the replaced and replacement text, not a patch, so the
 * transcript diffs them itself: common prefix/suffix first, then an LCS over
 * the changed middle. Edit strings are small; a pathological pair beyond the
 * LCS budget falls back to "all removed, then all added", which is still an
 * honest diff. Unchanged runs longer than the context window fold into a
 * single "N unchanged lines" marker.
 */

import { parseArgsObject, toolKindOf, toolPathArg } from './tool-kind';

export type DiffLine = {
  kind: 'context' | 'added' | 'removed';
  text: string;
  /** Line number in the new text (added/context), when the edit's position is known. */
  newNumber?: number;
};

export type DiffRow = DiffLine | { kind: 'fold'; count: number };

/** Upper bound on LCS cells (old lines × new lines) before the plain fallback. */
const LCS_CELL_BUDGET = 250_000;

export function splitLines(text: string): string[] {
  if (!text) return [];
  const lines = text.replace(/\r\n/g, '\n').split('\n');
  // A trailing newline ends the last line; it does not start an empty one.
  if (lines.length > 1 && lines[lines.length - 1] === '') lines.pop();
  return lines;
}

export function diffLines(before: string, after: string): DiffLine[] {
  const oldLines = splitLines(before);
  const newLines = splitLines(after);

  let prefix = 0;
  while (prefix < oldLines.length && prefix < newLines.length && oldLines[prefix] === newLines[prefix]) {
    prefix += 1;
  }
  let suffix = 0;
  while (
    suffix < oldLines.length - prefix
    && suffix < newLines.length - prefix
    && oldLines[oldLines.length - 1 - suffix] === newLines[newLines.length - 1 - suffix]
  ) {
    suffix += 1;
  }

  const oldMiddle = oldLines.slice(prefix, oldLines.length - suffix);
  const newMiddle = newLines.slice(prefix, newLines.length - suffix);
  const rows: DiffLine[] = oldLines.slice(0, prefix).map((text) => ({ kind: 'context', text }));
  rows.push(...diffMiddle(oldMiddle, newMiddle));
  rows.push(...oldLines.slice(oldLines.length - suffix).map((text): DiffLine => ({ kind: 'context', text })));
  return rows;
}

function diffMiddle(oldLines: string[], newLines: string[]): DiffLine[] {
  const n = oldLines.length;
  const m = newLines.length;
  if (n === 0) return newLines.map((text) => ({ kind: 'added', text }));
  if (m === 0) return oldLines.map((text) => ({ kind: 'removed', text }));
  if (n * m > LCS_CELL_BUDGET) {
    return [
      ...oldLines.map((text): DiffLine => ({ kind: 'removed', text })),
      ...newLines.map((text): DiffLine => ({ kind: 'added', text })),
    ];
  }

  // lengths[i * (m + 1) + j] = LCS length of oldLines[i..] and newLines[j..].
  const width = m + 1;
  const lengths = new Uint32Array((n + 1) * width);
  for (let i = n - 1; i >= 0; i -= 1) {
    for (let j = m - 1; j >= 0; j -= 1) {
      lengths[i * width + j] = oldLines[i] === newLines[j]
        ? lengths[(i + 1) * width + j + 1]! + 1
        : Math.max(lengths[(i + 1) * width + j]!, lengths[i * width + j + 1]!);
    }
  }

  const rows: DiffLine[] = [];
  let i = 0;
  let j = 0;
  while (i < n && j < m) {
    if (oldLines[i] === newLines[j]) {
      rows.push({ kind: 'context', text: oldLines[i]! });
      i += 1;
      j += 1;
    } else if (lengths[(i + 1) * width + j]! >= lengths[i * width + j + 1]!) {
      rows.push({ kind: 'removed', text: oldLines[i]! });
      i += 1;
    } else {
      rows.push({ kind: 'added', text: newLines[j]! });
      j += 1;
    }
  }
  while (i < n) rows.push({ kind: 'removed', text: oldLines[i++]! });
  while (j < m) rows.push({ kind: 'added', text: newLines[j++]! });
  return rows;
}

/** Keeps `context` unchanged lines around each change and folds the rest. */
export function foldUnchanged(lines: readonly DiffLine[], context = 3): DiffRow[] {
  const keep = new Uint8Array(lines.length);
  lines.forEach((line, index) => {
    if (line.kind === 'context') return;
    for (let offset = -context; offset <= context; offset += 1) {
      const target = index + offset;
      if (target >= 0 && target < lines.length) keep[target] = 1;
    }
  });
  const rows: DiffRow[] = [];
  let folded = 0;
  lines.forEach((line, index) => {
    if (keep[index] || line.kind !== 'context') {
      if (folded > 0) rows.push({ kind: 'fold', count: folded });
      folded = 0;
      rows.push(line);
    } else {
      folded += 1;
    }
  });
  if (folded > 0) rows.push({ kind: 'fold', count: folded });
  return rows;
}

export type ToolCallDiff = {
  path: string | null;
  lines: DiffLine[];
  added: number;
  removed: number;
  /** hashline edits name the lines they replace but not their old text. */
  replacedRange?: { start: number; end: number };
};

function countKinds(lines: readonly DiffLine[]): { added: number; removed: number } {
  let added = 0;
  let removed = 0;
  for (const line of lines) {
    if (line.kind === 'added') added += 1;
    else if (line.kind === 'removed') removed += 1;
  }
  return { added, removed };
}

/**
 * The diff an edit-style call makes, from its complete args. Returns null
 * while args are still streaming (partial JSON) or for non-edit tools.
 */
export function toolCallDiff(name: string, args: string | undefined): ToolCallDiff | null {
  const kind = toolKindOf(name);
  if (kind !== 'edit' && kind !== 'write') return null;
  const parsed = parseArgsObject(args);
  if (!parsed) return null;
  const path = toolPathArg(args);
  const text = (key: string) => (typeof parsed[key] === 'string' ? (parsed[key] as string) : null);

  if (kind === 'write') {
    const content = text('content') ?? text('file_text');
    if (content === null) return null;
    const lines = splitLines(content).map((line, index): DiffLine => ({ kind: 'added', text: line, newNumber: index + 1 }));
    return { path, lines, ...countKinds(lines) };
  }

  const oldString = text('old_string') ?? text('old_text') ?? text('old_content');
  const newString = text('new_string') ?? text('new_text');
  if (oldString !== null && newString !== null) {
    const lines = diffLines(oldString, newString);
    return { path, lines, ...countKinds(lines) };
  }

  // hashline_edit: new_content replaces start_line..end_line (or follows it).
  const newContent = text('new_content');
  const startLine = typeof parsed.start_line === 'number' ? parsed.start_line : null;
  if (newContent === null || startLine === null) return null;
  const insertAfter = parsed.insert_after === true;
  const endLine = typeof parsed.end_line === 'number' ? parsed.end_line : startLine;
  const firstNew = insertAfter ? startLine + 1 : startLine;
  const lines = splitLines(newContent).map((line, index): DiffLine => ({
    kind: 'added',
    text: line,
    newNumber: firstNew + index,
  }));
  const replaced = insertAfter ? 0 : Math.max(1, endLine - startLine + 1);
  return {
    path,
    lines,
    added: lines.length,
    removed: replaced,
    ...(insertAfter ? {} : { replacedRange: { start: startLine, end: Math.max(startLine, endLine) } }),
  };
}
