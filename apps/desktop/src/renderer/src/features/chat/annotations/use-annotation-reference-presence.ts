import { useEffect, useRef } from 'react';
import type { ComposerScratchReference } from '../composer/nodes/ComposerScratchRefNode';
import { ScratchReferencePresenceTracker } from '../scratchpad/reference-presence';
import { publishAnnotationReferencePresence } from './annotation-lifecycle';

/**
 * Draft highlights follow the composer, not runtime abandon/restore events.
 * Accepted submission suppresses abandonment of committed content, but must
 * still clear the draft's editable highlights. Unmount also releases them.
 */
export function useAnnotationReferencePresence(
  references: readonly ComposerScratchReference[],
): void {
  const tracker = useRef(new ScratchReferencePresenceTracker());
  useEffect(() => {
    for (const transition of tracker.current.reconcile(references)) {
      publishAnnotationReferencePresence(
        transition.reference,
        transition.present,
      );
    }
  }, [references]);
  useEffect(() => {
    const current = tracker.current;
    return () => {
      for (const transition of current.reconcile([])) {
        publishAnnotationReferencePresence(transition.reference, false);
      }
    };
  }, []);
}
