import type { ScratchDraftItem, ScratchRefPart } from 'cairnly-runtime-bindings/scratchpad';
import {
  scratchReferenceIdentity,
  type ScratchReferenceTransitionQueue,
} from './reference-presence';

export const LONG_PASTE_THRESHOLD_BYTES = 10_000;
export const LONG_PASTE_PREVIEW_CHARACTERS = 500;

export type ScratchComposerReference = {
  draftId: string;
  ref: ScratchRefPart;
};

export type ScratchComposerSubmission = {
  scratchDraftId: string;
  scratchRefs: ScratchRefPart[];
};

export function utf8ByteLength(value: string): number {
  return new TextEncoder().encode(value).byteLength;
}

export function isLongScratchPaste(value: string): boolean {
  return utf8ByteLength(value) > LONG_PASTE_THRESHOLD_BYTES;
}

/** What a paste becomes in the composer: images, or text too long to inline. */
export type ScratchPaste =
  | { kind: 'images'; files: File[] }
  | { kind: 'text'; text: string };

/** The scratchpad attachment a paste should become, or null to paste inline. */
export function scratchPasteFrom(
  clipboard: Pick<DataTransfer, 'items' | 'getData'>,
): ScratchPaste | null {
  const files = Array.from(clipboard.items)
    .filter((item) => item.kind === 'file' && item.type.startsWith('image/'))
    .map((item) => item.getAsFile())
    .filter((file): file is File => file !== null);
  if (files.length > 0) return { kind: 'images', files };
  const text = clipboard.getData('text/plain');
  return text && isLongScratchPaste(text) ? { kind: 'text', text } : null;
}

export function createLongPastePreview(value: string): string {
  const characters = Array.from(value);
  const preview = characters.slice(0, LONG_PASTE_PREVIEW_CHARACTERS).join('');
  return characters.length > LONG_PASTE_PREVIEW_CHARACTERS ? `${preview}…\n` : `${preview}\n`;
}

const CLIPBOARD_IMAGE_EXTENSIONS: Readonly<Record<string, string>> = {
  'image/avif': 'avif',
  'image/bmp': 'bmp',
  'image/gif': 'gif',
  'image/heic': 'heic',
  'image/heif': 'heif',
  'image/jpeg': 'jpg',
  'image/jpg': 'jpg',
  'image/png': 'png',
  'image/svg+xml': 'svg',
  'image/tiff': 'tiff',
  'image/webp': 'webp',
  'image/x-icon': 'ico',
};

function createPasteTimestamp(now: Date): string {
  return now.toISOString().replace(/[:.]/g, '-');
}

export function createClipboardImageDisplayName(
  mediaType: string,
  now = new Date(),
  index = 0,
): string {
  const normalizedMediaType = mediaType.split(';', 1)[0]?.trim().toLowerCase() ?? '';
  const extension = CLIPBOARD_IMAGE_EXTENSIONS[normalizedMediaType] ?? 'png';
  const sequence = index > 0 ? `-${index + 1}` : '';
  return `pasted-image-${createPasteTimestamp(now)}${sequence}.${extension}`;
}

export function createPasteDisplayName(now = new Date()): string {
  return `pasted-text-${createPasteTimestamp(now)}.txt`;
}

export function scratchSubmission(
  references: ScratchComposerReference[],
): ScratchComposerSubmission | null {
  if (references.length === 0) return null;
  const draftId = references[0]?.draftId;
  if (!draftId || references.some((reference) => reference.draftId !== draftId)) {
    throw new Error('A prompt cannot submit references from multiple Scratchpad drafts.');
  }
  return {
    scratchDraftId: draftId,
    scratchRefs: references.map((reference) => reference.ref),
  };
}

/**
 * Re-authorize every typed reference immediately before Chat submission.
 *
 * Restores participate in the same per-identity queue as editor presence
 * transitions. A chip removed while its submit-time restore is in flight is
 * therefore abandoned after the restore, never restored after abandonment.
 * The caller must reject submission when the returned identity check fails.
 */
export async function reconcileScratchReferencesForSubmit(
  references: readonly ScratchComposerReference[],
  transitionQueue: ScratchReferenceTransitionQueue,
  reconcile: (reference: ScratchComposerReference) => Promise<void>,
  currentReferences: () => readonly ScratchComposerReference[],
): Promise<boolean> {
  // Admit the complete captured set before yielding. Otherwise a deletion of
  // reference B while reference A is still restoring can abandon B first and
  // let a stale B restore run afterwards.
  const reconciliations = references.map((reference) => (
    transitionQueue.enqueue(
      { reference, present: true },
      ({ reference: queuedReference }) => reconcile(queuedReference),
    )
  ));
  const results = await Promise.allSettled(reconciliations);
  await transitionQueue.waitForIdle();
  const failure = results.find(
    (result): result is PromiseRejectedResult => result.status === 'rejected',
  );
  if (failure) throw failure.reason;
  return JSON.stringify(currentReferences().map(scratchReferenceIdentity))
    === JSON.stringify(references.map(scratchReferenceIdentity));
}

/** Prevent persisted renderer metadata from overriding the draft manifest. */
export function scratchReferenceMatchesDraftItem(
  reference: ScratchRefPart,
  item: ScratchDraftItem,
): boolean {
  if (
    reference.type !== item.type
    || reference.scratchType !== item.scratchType
    || reference.refId !== item.refId
    || reference.token !== item.token
    || reference.providerId !== item.providerId
    || reference.displayName !== item.displayName
    || reference.target.kind !== item.target.kind
    || JSON.stringify(reference.annotation ?? null) !== JSON.stringify(item.annotation ?? null)
  ) return false;

  if (reference.target.kind === 'local_content' && item.target.kind === 'local_content') {
    return reference.target.contentId === item.target.contentId
      && reference.target.mediaType === item.target.mediaType
      && reference.target.sizeBytes === item.target.sizeBytes
      && reference.target.sha256 === item.target.sha256;
  }
  if (reference.target.kind === 'local_path' && item.target.kind === 'local_path') {
    return reference.target.canonicalPath === item.target.canonicalPath;
  }
  if (reference.target.kind === 'external' && item.target.kind === 'external') {
    return reference.target.resourceType === item.target.resourceType
      && reference.target.resourceId === item.target.resourceId
      && (reference.target.canonicalUrl ?? null) === (item.target.canonicalUrl ?? null);
  }
  return false;
}
