/**
 * Serialization helpers shared by the LexicalTextEditor core and its
 * plugins. The editor round-trips content in two representations:
 *   - markdown (submit, history recall, legacy drafts) via the caller's
 *     transformer set, and
 *   - native Lexical editor-state JSON (draft persistence), which is
 *     lossless for custom decorator nodes.
 */

import {
  $convertFromMarkdownString,
  $convertToMarkdownString,
  type Transformer,
} from '@lexical/markdown';
import {
  $createParagraphNode,
  $getRoot,
  $isElementNode,
  $isParagraphNode,
  $isTextNode,
  type LexicalEditor,
  type LexicalNode,
} from 'lexical';

export const SERIALIZED_EDITOR_STATE_DRAFT_PREFIX = '\u001ecairnly-lexical-draft:v1:';

/** Wrap native Lexical JSON in an unambiguous, versioned draft representation. */
export function encodeSerializedEditorStateDraft(serializedState: string): string {
  return `${SERIALIZED_EDITOR_STATE_DRAFT_PREFIX}${serializedState}`;
}

/** Return native Lexical JSON only for drafts written with our explicit marker. */
export function decodeSerializedEditorStateDraft(text: string): string | null {
  if (!text.startsWith(SERIALIZED_EDITOR_STATE_DRAFT_PREFIX)) return null;
  const serializedState = text.slice(SERIALIZED_EDITOR_STATE_DRAFT_PREFIX.length);
  return serializedState.length > 0 ? serializedState : null;
}

/** Detects explicitly marked Lexical state without guessing from user content. */
export function isSerializedEditorState(text: string): boolean {
  return decodeSerializedEditorStateDraft(text) !== null;
}

/**
 * Check whether the document contains non-whitespace content without building
 * one full-document string. The walk normally exits on the first text or
 * decorator node, keeping the composer typing path effectively constant-time.
 */
export function $hasNonWhitespaceContent(): boolean {
  const pending: LexicalNode[] = [...$getRoot().getChildren()];
  while (pending.length > 0) {
    const node = pending.pop();
    if (!node) continue;
    if ($isElementNode(node)) {
      pending.push(...node.getChildren());
      continue;
    }
    if (/\S/.test(node.getTextContent())) return true;
  }
  return false;
}

/**
 * Whether the document is a single empty paragraph: what the editor shows its
 * placeholder for (a fresh or cleared editor, or one whose text was deleted).
 * An inline node without text, such as an attachment still uploading, is
 * content, as it is to Lexical's own placeholder check.
 */
export function $isEmptyDocument(): boolean {
  const root = $getRoot();
  if (root.getChildrenSize() > 1 || root.getTextContent() !== '') return false;
  const block = root.getFirstChild();
  return (
    block === null ||
    ($isParagraphNode(block) && block.getIndent() === 0 && block.getChildren().every($isTextNode))
  );
}

/** Serialize the editor's current document to markdown. */
export function readEditorMarkdown(editor: LexicalEditor, transformers: Transformer[]): string {
  let text = '';
  editor.getEditorState().read(() => {
    text = $convertToMarkdownString(transformers);
  });
  return text;
}

/**
 * Snapshot the editor in the same lossless representation used by persisted
 * composer drafts. This is synchronous so a consumer can safely hand the
 * document to another editor surface before the current one unmounts.
 */
export function readSerializedEditorDraft(editor: LexicalEditor): string {
  const state = editor.getEditorState();
  let isEmpty = true;
  state.read(() => {
    isEmpty = $getRoot().getTextContent().length === 0;
  });
  return isEmpty
    ? ''
    : encodeSerializedEditorStateDraft(JSON.stringify(state.toJSON()));
}

/**
 * Replace the document with `text` parsed as markdown, placing the caret at
 * the end. Must run inside `editor.update()`.
 */
export function $replaceRootText(text: string, transformers: Transformer[]): void {
  const root = $getRoot();
  root.clear();
  if (text) {
    $convertFromMarkdownString(text, transformers);
    const lastChild = root.getLastChild();
    if (lastChild && 'selectEnd' in lastChild && typeof lastChild.selectEnd === 'function') {
      (lastChild as { selectEnd: () => void }).selectEnd();
    }
    return;
  }

  const para = $createParagraphNode();
  root.append(para);
  para.selectEnd();
}
