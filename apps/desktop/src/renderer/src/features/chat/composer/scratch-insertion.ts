import {
  $createParagraphNode,
  $createTextNode,
  $getRoot,
  $getSelection,
  $isElementNode,
  $isRangeSelection,
  type LexicalNode,
} from 'lexical';

import {
  $createComposerScratchPendingNode,
  ComposerScratchPendingNode,
} from './nodes/ComposerScratchPendingNode';
import {
  $createComposerScratchRefNode,
  ComposerScratchRefNode,
  type ComposerScratchReference,
} from './nodes/ComposerScratchRefNode';
import { scratchReferenceIdentity } from '../scratchpad/reference-presence';

const SCRATCH_TOKEN_BOUNDARY_CHARACTER = /[A-Za-z0-9_-]/;

/**
 * Keep a structured token distinct from user text immediately before it.
 *
 * The runtime deliberately ignores token-looking substrings embedded in a
 * larger URL-safe word. Scratch nodes are visually rendered outside the
 * editor, so this separator is part of their hidden serialization contract.
 */
function $ensureScratchTokenLeftBoundary(node: ComposerScratchRefNode): boolean {
  const previousText = node.getPreviousSibling()?.getTextContent() ?? '';
  const previousCharacter = previousText.at(-1);
  if (previousCharacter && SCRATCH_TOKEN_BOUNDARY_CHARACTER.test(previousCharacter)) {
    node.insertBefore($createTextNode(' '));
    return true;
  }
  return false;
}

/** Repair typed references restored from drafts written before boundary-safe insertion. */
export function $normalizeScratchReferenceTokenBoundaries(): number {
  const pending: LexicalNode[] = [...$getRoot().getChildren()].reverse();
  let repaired = 0;
  while (pending.length > 0) {
    const node = pending.pop();
    if (!node) continue;
    if (node instanceof ComposerScratchRefNode) {
      if ($ensureScratchTokenLeftBoundary(node)) repaired += 1;
      continue;
    }
    if ($isElementNode(node)) pending.push(...node.getChildren().reverse());
  }
  return repaired;
}

function $hasScratchReference(reference: ComposerScratchReference): boolean {
  const identity = scratchReferenceIdentity(reference);
  const pending: LexicalNode[] = [...$getRoot().getChildren()].reverse();
  while (pending.length > 0) {
    const node = pending.pop();
    if (!node) continue;
    if (node instanceof ComposerScratchRefNode) {
      if (scratchReferenceIdentity(node.getReference()) === identity) return true;
      continue;
    }
    if ($isElementNode(node)) pending.push(...node.getChildren().reverse());
  }
  return false;
}

/** Insert a ready Scratchpad reference at the current selection. */
export function $insertScratchReferenceAtSelection(
  reference: ComposerScratchReference,
  leadingText = '',
): boolean {
  // Runtime staging is idempotent and can return the same manifest item to
  // overlapping picker or drag requests. Keep that identity singular in the
  // prompt while leaving undo/paste reconciliation free to handle temporary
  // duplicate nodes created outside this ready-insertion path.
  if ($hasScratchReference(reference)) return false;
  const referenceNode = $createComposerScratchRefNode(reference);
  const nodes: LexicalNode[] = [];
  if (leadingText) nodes.push($createTextNode(leadingText));
  nodes.push(referenceNode, $createTextNode(' '));

  const selection = $getSelection();
  if ($isRangeSelection(selection)) {
    selection.insertNodes(nodes);
  } else {
    const paragraph = $createParagraphNode();
    paragraph.append(...nodes);
    $getRoot().append(paragraph);
    paragraph.selectEnd();
  }
  $ensureScratchTokenLeftBoundary(referenceNode);
  return true;
}

/** Ensure every occurrence has the replacement metadata, preserving its text position. */
export function $replaceScratchReference(
  current: ComposerScratchReference,
  replacement: ComposerScratchReference,
): boolean {
  const currentIdentity = scratchReferenceIdentity(current);
  if (currentIdentity === scratchReferenceIdentity(replacement)) {
    // An unchanged comment is staged idempotently. Success means its chip is
    // still present, not that a new Lexical node had to be created.
    return $hasScratchReference(current);
  }

  const pending: LexicalNode[] = [...$getRoot().getChildren()].reverse();
  const matches: ComposerScratchRefNode[] = [];
  while (pending.length > 0) {
    const node = pending.pop();
    if (!node) continue;
    if (node instanceof ComposerScratchRefNode) {
      if (scratchReferenceIdentity(node.getReference()) === currentIdentity) matches.push(node);
      continue;
    }
    if ($isElementNode(node)) pending.push(...node.getChildren().reverse());
  }
  for (const node of matches) {
    const replacementNode = $createComposerScratchRefNode(replacement);
    node.replace(replacementNode);
    $ensureScratchTokenLeftBoundary(replacementNode);
  }
  return matches.length > 0;
}

function $findPendingInsertion(uploadId: string): ComposerScratchPendingNode | null {
  const pending: LexicalNode[] = [...$getRoot().getChildren()].reverse();
  while (pending.length > 0) {
    const node = pending.pop();
    if (!node) continue;
    if (node instanceof ComposerScratchPendingNode && node.getUploadId() === uploadId) {
      return node;
    }
    if ($isElementNode(node)) pending.push(...node.getChildren().reverse());
  }
  return null;
}

/** Reserve the current Lexical selection before an asynchronous upload starts. */
export function $reserveScratchInsertion(uploadId: string, displayName: string): boolean {
  if ($findPendingInsertion(uploadId)) return false;
  const marker = $createComposerScratchPendingNode(uploadId, displayName);
  const selection = $getSelection();
  if ($isRangeSelection(selection)) {
    selection.insertNodes([marker]);
    return true;
  }

  const paragraph = $createParagraphNode();
  paragraph.append(marker);
  $getRoot().append(paragraph);
  paragraph.selectEnd();
  return true;
}

/**
 * Resolve an upload in place. The pending marker, rather than the current
 * caret, determines where the preview and typed reference are inserted.
 */
export function $resolveScratchInsertion(
  uploadId: string,
  reference: ComposerScratchReference,
  leadingText = '',
): boolean {
  const marker = $findPendingInsertion(uploadId);
  if (!marker) return false;

  const referenceNode = $createComposerScratchRefNode(reference);
  const nodes: LexicalNode[] = [];
  if (leadingText) nodes.push($createTextNode(leadingText));
  nodes.push(referenceNode, $createTextNode(' '));

  const [first, ...rest] = nodes;
  if (!first) return false;
  marker.replace(first);
  let previous = first;
  for (const node of rest) {
    previous.insertAfter(node);
    previous = node;
  }
  $ensureScratchTokenLeftBoundary(referenceNode);
  return true;
}

/** Remove a reservation that can no longer produce a reference. */
export function $discardScratchInsertion(uploadId: string): boolean {
  const marker = $findPendingInsertion(uploadId);
  if (!marker) return false;
  marker.remove();
  return true;
}

/**
 * Browser upload bytes are renderer-memory-only, so persisted placeholders
 * cannot resume. Remove only nodes that came through `importJSON`; live
 * reservations created during this mount remain untouched.
 */
export function $discardRestoredScratchInsertions(): number {
  const pending: LexicalNode[] = [...$getRoot().getChildren()].reverse();
  const restored: ComposerScratchPendingNode[] = [];
  while (pending.length > 0) {
    const node = pending.pop();
    if (!node) continue;
    if (node instanceof ComposerScratchPendingNode && node.isRestored()) {
      restored.push(node);
      continue;
    }
    if ($isElementNode(node)) pending.push(...node.getChildren().reverse());
  }
  for (const node of restored) node.remove();
  return restored.length;
}
