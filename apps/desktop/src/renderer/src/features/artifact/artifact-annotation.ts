/**
 * Comments on parts of an artifact, as file annotations on the artifact's file.
 *
 * In a running artifact the user picks an element (see the annotate agent in
 * `cairnly-runtime-bindings/artifact`); in a Markdown artifact they select text.
 * Either way the comment lands in the composer as an annotation on the
 * artifact (by id: its file lives in the runtime data dir, outside the
 * workspace, and the runtime names the path for the agent), pinned to the
 * content shown, with the lines it came from when they can be found, and a
 * quote that tells the agent what was picked: the element, its text, the
 * slide, and its source lines.
 *
 * Pure (no React, no aliases) so node:test can import it directly.
 */

import type { ArtifactElementPick } from 'cairnly-runtime-bindings/artifact';
import type { ArtifactKind } from 'cairnly-runtime-bindings/types';
import type { ArtifactAnnotationTarget } from 'cairnly-runtime-bindings/scratchpad';

export type LineRange = { start: number; end: number };

/** Lines quoted from the source at most; the agent can read the rest. */
const MAX_QUOTED_LINES = 60;
/** How far below an element's first line its closing tag is looked for. */
const MAX_ELEMENT_LINES = 400;

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function indentOf(line: string): number {
  return line.length - line.trimStart().length;
}

/**
 * Whether the element whose tag starts at `from` in `text` also ends on that
 * line: a self-closing opening tag, or its closing tag later on the line.
 */
function endsOnLine(text: string, from: number, tag: string): boolean {
  let braces = 0;
  let quote: string | null = null;
  for (let i = from + 1; i < text.length; i++) {
    const ch = text[i]!;
    if (quote) {
      if (ch === quote) quote = null;
    } else if (ch === '"' || ch === "'" || ch === '`') {
      quote = ch;
    } else if (ch === '{') {
      braces += 1;
    } else if (ch === '}') {
      braces = Math.max(0, braces - 1);
    } else if (ch === '>' && braces === 0) {
      if (text[i - 1] === '/') return true;
      return new RegExp(`</${escapeRegExp(tag)}\\s*>`, 'i').test(text.slice(i + 1));
    }
  }
  return false;
}

/**
 * The lines an element spans, given the line its tag opens on. A one-line
 * element is that line; otherwise its closing tag (`</tag>`, or a lone `/>`)
 * is the next line at the same indentation. Formatted JSX and HTML read this
 * way; anything else falls back to the opening line.
 */
export function elementLineRange(source: string, line: number, tag: string): LineRange | null {
  const lines = source.split(/\r?\n/);
  const text = lines[line - 1];
  if (text === undefined) return null;
  const single = { start: line, end: line };
  const open = text.search(new RegExp(`<${escapeRegExp(tag)}(?=[\\s/>]|$)`, 'i'));
  if (open === -1 || endsOnLine(text, open, tag)) return single;

  const indent = indentOf(text);
  const closing = new RegExp(`^(?:</${escapeRegExp(tag)}\\s*>|/>)`, 'i');
  for (let i = line; i < Math.min(lines.length, line + MAX_ELEMENT_LINES); i++) {
    const candidate = lines[i]!;
    const trimmed = candidate.trim();
    if (!trimmed) continue;
    const depth = indentOf(candidate);
    if (depth < indent) break;
    if (depth === indent) return closing.test(trimmed) ? { start: line, end: i + 1 } : single;
  }
  return single;
}

/** Spans of `<!-- -->`, `<script>` and `<style>` content, where tags are not elements. */
function inertSpans(source: string): Array<[number, number]> {
  const spans: Array<[number, number]> = [];
  for (const match of source.matchAll(/<!--[\s\S]*?(?:-->|$)|<(script|style)\b[^>]*>[\s\S]*?(?:<\/\1\s*>|$)/gi)) {
    const start = match.index! + (match[1] ? match[0].indexOf('>') + 1 : 0);
    spans.push([start, match.index! + match[0].length]);
  }
  return spans;
}

/**
 * The line of the `index`th `<tag>` in an HTML artifact, when the page has as
 * many of them as the source writes (so none came from scripts); else null.
 */
export function htmlElementLine(source: string, tag: string, index: number, count: number): number | null {
  if (index < 0 || count <= 0) return null;
  const inert = inertSpans(source);
  const starts = [...source.matchAll(new RegExp(`<${escapeRegExp(tag)}(?=[\\s/>])`, 'gi'))]
    .map((match) => match.index!)
    .filter((at) => !inert.some(([from, to]) => at >= from && at < to));
  if (starts.length !== count) return null;
  const at = starts[index]!;
  return source.slice(0, at).split('\n').length;
}

/** Markdown reduced to its words, the way it reads rendered. */
function plainMarkdown(text: string): string {
  return text
    .replace(/!?\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/[*_`~#>|]/g, ' ')
    .replace(/^\s*(?:[-+]|\d+[.)])\s+/, '')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();
}

/** Short snippets must be unique in the file to count as found. */
const UNIQUE_BELOW = 20;

/**
 * The lines a selection in a rendered Markdown artifact came from: its first
 * and last rendered lines, found in the source with Markdown syntax ignored.
 * Null when they cannot be placed with confidence.
 */
export function markdownSelectionLines(source: string, selectedText: string): LineRange | null {
  const wanted = selectedText.split(/\n+/).map(plainMarkdown).filter(Boolean);
  if (wanted.length === 0) return null;
  const lines = source.split(/\r?\n/).map(plainMarkdown);
  const first = wanted[0]!.slice(0, 80);
  const last = wanted.at(-1)!.slice(-80);

  const starts = lines.flatMap((line, i) => (line.includes(first) ? [i] : []));
  if (starts.length === 0 || (starts.length > 1 && first.length < UNIQUE_BELOW)) return null;
  const start = starts[0]!;
  if (wanted.length === 1) return { start: start + 1, end: start + 1 };
  for (let i = start + 1; i < lines.length; i++) {
    if (lines[i]!.includes(last)) return { start: start + 1, end: i + 1 };
  }
  return null;
}

/** Where a picked element's source is, as lines of the artifact file. */
export function pickLineRange(kind: ArtifactKind, content: string, pick: ArtifactElementPick): LineRange | null {
  if (pick.source) return elementLineRange(content, pick.source.line, pick.source.tag);
  if (kind !== 'html') return null;
  const line = htmlElementLine(content, pick.tag, pick.index, pick.count);
  return line === null ? null : elementLineRange(content, line, pick.tag);
}

function quoteText(text: string): string {
  return `"${text.length > 160 ? `${text.slice(0, 159)}…` : text}"`;
}

/** `<h1> "Growth doubled"`, or the element's label when it has no text. */
export function describePick(pick: ArtifactElementPick): string {
  const label = pick.text || pick.attributes['aria-label'] || pick.attributes.alt || pick.attributes.title || pick.attributes.placeholder;
  return label ? `<${pick.tag}> ${quoteText(label)}` : `<${pick.tag}>`;
}

function sourceLines(content: string, range: LineRange): string {
  const lines = content.split(/\r?\n/).slice(range.start - 1, range.end);
  const shown = lines.slice(0, MAX_QUOTED_LINES);
  if (lines.length > shown.length) shown.push(`… (${lines.length - shown.length} more lines)`);
  return shown.join('\n');
}

export type ArtifactAnnotationDraft = {
  target: ArtifactAnnotationTarget;
  quotedText: string;
};

function artifactTarget(artifactId: string, revision: string, range: LineRange | null): ArtifactAnnotationTarget {
  return { kind: 'artifact', artifactId, revision, ...(range ? { startLine: range.start, endLine: range.end } : {}) };
}

/**
 * The annotation for a picked element. `revision` pins it to the content
 * shown (`sha256:<hex>`, as the Files pane does).
 */
export function elementAnnotationDraft(input: {
  artifactId: string;
  /** The file's name, for the quote. */
  fileName: string;
  kind: ArtifactKind;
  content: string;
  revision: string;
  pick: ArtifactElementPick;
}): ArtifactAnnotationDraft {
  const { artifactId, fileName, kind, content, revision, pick } = input;
  const range = pickLineRange(kind, content, pick);
  const where = pick.slide ? ` on slide ${pick.slide}` : '';
  const header = [`Picked element: ${describePick(pick)}${where}`];
  if (pick.attributes.class) header.push(`class="${pick.attributes.class}"`);
  if (range) {
    const span = range.start === range.end ? `line ${range.start}` : `lines ${range.start}-${range.end}`;
    const whose = pick.source && !pick.source.exact ? `the <${pick.source.tag}> it is inside` : 'its markup';
    header.push(`${fileName}, ${span} (${whose}):`);
  }
  return {
    target: artifactTarget(artifactId, revision, range),
    quotedText: range ? `${header.join('\n')}\n${sourceLines(content, range)}` : header.join('\n'),
  };
}

/** The annotation for text selected in a rendered Markdown artifact. */
export function markdownAnnotationDraft(input: {
  artifactId: string;
  content: string;
  revision: string;
  selectedText: string;
}): ArtifactAnnotationDraft {
  const { artifactId, content, revision, selectedText } = input;
  return {
    target: artifactTarget(artifactId, revision, markdownSelectionLines(content, selectedText)),
    quotedText: selectedText,
  };
}
