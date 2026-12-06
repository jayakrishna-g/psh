/**
 * What each artifact kind is as a file and on screen.
 *
 * Markdown kinds (`document`, `plan`) render with the chat's Markdown
 * renderer; code kinds (`html`, `react`) run in the artifact sandbox, React
 * wrapped in the page `reactArtifactDocument` builds (shared with Cairnly web).
 *
 * Pure (no React, no aliases) so node:test can import it directly.
 */

import { artifactPage, type ArtifactPageOptions } from 'cairnly-runtime-bindings/artifact';
import type { ArtifactKind, ArtifactSummary } from 'cairnly-runtime-bindings/types';

export const ARTIFACT_KINDS: ReadonlySet<string> = new Set<ArtifactKind>(['document', 'html', 'react', 'slides', 'poster', 'plan']);

type ArtifactFileType = {
  mediaType: string;
  /** Code fence language for the source view; null for Markdown, which renders as itself. */
  language: string | null;
};

const FILE_TYPES: Record<ArtifactKind, ArtifactFileType> = {
  document: { mediaType: 'text/markdown', language: null },
  plan: { mediaType: 'text/markdown', language: null },
  html: { mediaType: 'text/html', language: 'html' },
  react: { mediaType: 'text/javascript', language: 'jsx' },
  slides: { mediaType: 'text/javascript', language: 'jsx' },
  poster: { mediaType: 'text/javascript', language: 'jsx' },
};

export function artifactFileType(kind: ArtifactKind): ArtifactFileType {
  return FILE_TYPES[kind];
}

/** Decks and posters draw on a fixed-size canvas, set on a backdrop (the host's, when given). */
export function artifactHasCanvas(kind: ArtifactKind): boolean {
  return kind === 'slides' || kind === 'poster';
}

/**
 * The page the artifact sandbox runs for a code artifact; null for the
 * Markdown kinds. `annotatable` pages let the user pick elements to comment on.
 */
export function artifactSandboxPage(
  kind: ArtifactKind,
  content: string,
  title: string,
  options: ArtifactPageOptions = {},
): string | null {
  return artifactPage(kind, content, title, options);
}

/**
 * Styles that turn an artifact page into a still thumbnail: no deck controls
 * or notes and nothing to scroll. Decks and posters drop their backdrop so the
 * canvas sits on the card's own surface (the frame is transparent); pages keep
 * the white they render on. Added after the page's own styles so they win.
 */
const THUMBNAIL_STYLE =
  '<style data-cairnly-thumbnail>' +
  '.cairnly-bar,.cairnly-notes{display:none!important}' +
  'html,body{overflow:hidden!important;scrollbar-width:none}' +
  'html{background:#fff}' +
  'html:has(.cairnly-deck),html:has(.cairnly-poster),body:has(.cairnly-deck),body:has(.cairnly-poster){background:transparent!important}' +
  '.cairnly-stage-box{box-shadow:0 6px 18px rgb(0 0 0/0.16)!important}' +
  '</style>';

/** The sandbox page for a card thumbnail of a code artifact; null for the Markdown kinds. */
export function artifactThumbnailPage(
  kind: ArtifactKind,
  content: string,
  title: string,
  assets?: Readonly<Record<string, string>>,
): string | null {
  const page = artifactSandboxPage(kind, content, title, { assets });
  if (page === null) return null;
  const head = page.search(/<\/head\s*>/i);
  // Without a head, append: a style before the doctype would put the page in quirks mode.
  return head === -1 ? `${page}${THUMBNAIL_STYLE}` : `${page.slice(0, head)}${THUMBNAIL_STYLE}${page.slice(head)}`;
}

/**
 * What people make, as the Artifacts page offers it. Each maps to the kinds it
 * produces, the bundled skill that guides the agent, and the workspace
 * template a new workspace for it starts from.
 */
export type ArtifactCategory = 'docs' | 'slides' | 'posters' | 'web';

export const ARTIFACT_CATEGORY_ORDER: readonly ArtifactCategory[] = ['docs', 'slides', 'posters', 'web'];

export const ARTIFACT_CATEGORIES: Record<
  ArtifactCategory,
  { kinds: readonly ArtifactKind[]; kind: ArtifactKind; skill: string; template: string }
> = {
  docs: { kinds: ['document', 'plan'], kind: 'document', skill: 'artifact-reports', template: 'artifact-reports' },
  slides: { kinds: ['slides'], kind: 'slides', skill: 'artifact-slides', template: 'artifact-slides' },
  posters: { kinds: ['poster'], kind: 'poster', skill: 'artifact-posters', template: 'artifact-posters' },
  web: { kinds: ['react', 'html'], kind: 'react', skill: 'artifact-dashboards', template: 'artifact-dashboards' },
};

/**
 * The kind an artifact is shown as: an `html` artifact the agent made as a
 * report (`report`) is a document to the user, with the documents' icon,
 * label and filter, though it still runs as a page.
 */
export function artifactLook(kind: ArtifactKind, report?: boolean | null): ArtifactKind {
  return kind === 'html' && report ? 'document' : kind;
}

export function artifactCategory(kind: ArtifactKind): ArtifactCategory {
  return ARTIFACT_CATEGORY_ORDER.find((category) => ARTIFACT_CATEGORIES[category].kinds.includes(kind)) ?? 'docs';
}

/**
 * The first message of a chat started from the Artifacts page: names the kind
 * and the skill so the agent goes straight to the right format, then the
 * user's own words. Visible in the chat, so nothing happens behind their back.
 */
export function artifactCreationPrompt(category: ArtifactCategory, request: string): string {
  const { kind, skill } = ARTIFACT_CATEGORIES[category];
  // A report is a designed page; Markdown only when the request asks for it.
  const what =
    category === 'docs'
      ? 'Create a report artifact: a designed `html` page (a Markdown `document` only if the request asks for Markdown).'
      : `Create a \`${kind}\` artifact.`;
  return `${what} Load the \`${skill}\` skill first and follow it.\n\n${request.trim()}`;
}

type PromptArtifact = Pick<ArtifactSummary, 'kind' | 'title' | 'path' | 'source'>;

/**
 * The first message of a chat that changes one of the user's artifacts: which
 * file, its skill, and to edit it in place, then the user's words.
 */
export function artifactEditPrompt(artifact: PromptArtifact, request: string): string {
  const { skill } = ARTIFACT_CATEGORIES[artifactCategory(artifact.kind)];
  return (
    `Change the \`${artifact.kind}\` artifact "${artifact.title}" at \`${artifact.path}\`. ` +
    `Load the \`${skill}\` skill first and follow it, and edit that file in place rather than creating a new artifact.` +
    `\n\n${request.trim()}`
  );
}

/**
 * The first message of a chat that forks an artifact: which copy to change
 * (of the user's own artifact, or of someone's shared one) and its skill, to
 * change the copy in place and leave the original alone, then the user's words.
 */
export function artifactForkPrompt(copy: PromptArtifact, request: string): string {
  const { skill } = ARTIFACT_CATEGORIES[artifactCategory(copy.kind)];
  const original = copy.source?.title ?? copy.title;
  const from = copy.source?.owner_name ? `"${original}" by ${copy.source.owner_name}` : `"${original}"`;
  return (
    `Fork and edit ${from}: my copy is the \`${copy.kind}\` artifact at \`${copy.path}\`. ` +
    `Load the \`${skill}\` skill first and follow it. Change that copy in place as I describe below, ` +
    `leaving the original as it is, and give it a fitting title with \`rename_artifact\` if the change makes it something new.` +
    `\n\n${request.trim()}`
  );
}

/** What an artifact chat's first message asked for, as `parseArtifactRequest` reads it back. */
export type ArtifactRequest = {
  mode: 'create' | 'fork' | 'edit';
  kind: ArtifactKind;
  /** The artifact forked or edited. */
  title?: string;
  /** Who shared the artifact forked. */
  owner?: string;
  /** The user's own words. */
  request: string;
};

const CREATE_PREAMBLE = /^Create a `([a-z]+)` artifact\. Load the `[\w-]+` skill first and follow it\.$/;
// As `artifactCreationPrompt` writes it now, and as it wrote it before, so earlier chats keep their chip.
const CREATE_DOCUMENT_PREAMBLE =
  /^Create a report (?:artifact: a designed `html` page \(a Markdown `document` only if the request asks for Markdown\)|or document artifact: an `html` page or a Markdown `document`, whichever suits the request)\. Load the `[\w-]+` skill first and follow it\.$/;
const FORK_PREAMBLE = /^Fork and edit "(.+?)"(?: by (.+?))?: my copy is the `([a-z]+)` artifact at `[^`]+`\. Load the `[\w-]+` skill first/;
const EDIT_PREAMBLE = /^Change the `([a-z]+)` artifact "(.+)" at `[^`]+`\. Load the `[\w-]+` skill first/;

/**
 * The request in a message these builders wrote: its instructions to the
 * agent (the first paragraph) read back as what was asked, and the user's own
 * words. Null for any other message. The chat shows the request as a chip
 * instead of the instructions.
 */
export function parseArtifactRequest(message: string): ArtifactRequest | null {
  const split = message.indexOf('\n\n');
  if (split === -1) return null;
  const preamble = message.slice(0, split);
  const request = message.slice(split + 2);
  const known = (kind: string | undefined): kind is ArtifactKind => kind !== undefined && ARTIFACT_KINDS.has(kind);
  const created = CREATE_PREAMBLE.exec(preamble);
  if (created) return known(created[1]) ? { mode: 'create', kind: created[1], request } : null;
  if (CREATE_DOCUMENT_PREAMBLE.test(preamble)) return { mode: 'create', kind: 'document', request };
  const forked = FORK_PREAMBLE.exec(preamble);
  if (forked) {
    return known(forked[3])
      ? { mode: 'fork', kind: forked[3], title: forked[1], ...(forked[2] ? { owner: forked[2] } : {}), request }
      : null;
  }
  const edited = EDIT_PREAMBLE.exec(preamble);
  if (edited) return known(edited[1]) ? { mode: 'edit', kind: edited[1], title: edited[2], request } : null;
  return null;
}
