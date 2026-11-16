import type { ComposerScratchReference } from '../composer/nodes/ComposerScratchRefNode';
import { scratchReferenceIdentity } from '../scratchpad/reference-presence';

export type RetainedAnnotationReference = {
  reference: ComposerScratchReference;
  comment: string;
  present: boolean;
};

export type AnnotationLifecycleEvent =
  | {
      type: 'presence';
      reference: ComposerScratchReference;
      present: boolean;
    }
  | {
      type: 'replacement';
      previous: ComposerScratchReference;
      replacement: ComposerScratchReference;
    };

type AnnotationLifecycleListener = (event: AnnotationLifecycleEvent) => void;

const annotationLifecycleListeners = new Set<AnnotationLifecycleListener>();

/** Staging retries can return an existing immutable reference; retain one visual per identity. */
export function retainAnnotationReference<T extends RetainedAnnotationReference>(
  records: readonly T[],
  annotation: T,
): T[] {
  const identity = scratchReferenceIdentity(annotation.reference);
  const index = records.findIndex((record) => scratchReferenceIdentity(record.reference) === identity);
  if (index < 0) return [...records, annotation];
  return records.map((record, currentIndex) => currentIndex === index ? annotation : record);
}

/**
 * Reconcile renderer-owned annotation visuals with the typed reference that
 * authorizes them. Records remain in memory while absent so Lexical undo can
 * restore precisely the highlight it removed.
 */
export function applyAnnotationLifecycleEvent<T extends RetainedAnnotationReference>(
  records: readonly T[],
  event: AnnotationLifecycleEvent,
): T[] {
  if (event.type === 'presence') {
    const identity = scratchReferenceIdentity(event.reference);
    return records.map((record) => (
      scratchReferenceIdentity(record.reference) === identity
        ? { ...record, present: event.present }
        : record
    ));
  }

  const previousIdentity = scratchReferenceIdentity(event.previous);
  const replacementIdentity = scratchReferenceIdentity(event.replacement);
  const comment = event.replacement.ref.annotation?.comment;
  const previous = records.find((record) => (
    scratchReferenceIdentity(record.reference) === previousIdentity
  ));
  if (!previous) return [...records];

  // Keep both immutable versions: Lexical undo restores the previous token,
  // and its presence event must still have a matching range/comment to show.
  const updated = records.map((record) => {
    const identity = scratchReferenceIdentity(record.reference);
    if (identity === replacementIdentity) {
      return { ...record, comment: comment ?? record.comment, present: true };
    }
    return identity === previousIdentity ? { ...record, present: false } : record;
  });
  if (!records.some((record) => scratchReferenceIdentity(record.reference) === replacementIdentity)) {
    updated.push({
      ...previous,
      reference: event.replacement,
      comment: comment ?? previous.comment,
      present: true,
    });
  }
  return updated;
}

export function subscribeAnnotationLifecycle(
  listener: AnnotationLifecycleListener,
): () => void {
  annotationLifecycleListeners.add(listener);
  return () => annotationLifecycleListeners.delete(listener);
}

function publishAnnotationLifecycle(event: AnnotationLifecycleEvent): void {
  for (const listener of annotationLifecycleListeners) listener(event);
}

export function publishAnnotationReferencePresence(
  reference: ComposerScratchReference,
  present: boolean,
): void {
  if (reference.ref.scratchType !== 'annotation') return;
  publishAnnotationLifecycle({ type: 'presence', reference, present });
}

export function publishAnnotationReferenceReplacement(
  previous: ComposerScratchReference,
  replacement: ComposerScratchReference,
): void {
  if (
    previous.ref.scratchType !== 'annotation'
    || replacement.ref.scratchType !== 'annotation'
  ) return;
  publishAnnotationLifecycle({ type: 'replacement', previous, replacement });
}
