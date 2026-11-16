import { useCallback, useEffect, useLayoutEffect, useRef } from 'react';
import { useLexicalComposerContext } from '@lexical/react/LexicalComposerContext';
import {
  $getRoot,
  $isElementNode,
  type LexicalNode,
} from 'lexical';

import {
  ComposerScratchRefNode,
  type ComposerScratchReference,
} from '../nodes/ComposerScratchRefNode';
import {
  $discardRestoredScratchInsertions,
  $discardScratchInsertion,
  $insertScratchReferenceAtSelection,
  $normalizeScratchReferenceTokenBoundaries,
  $replaceScratchReference,
  $reserveScratchInsertion,
  $resolveScratchInsertion,
} from '../scratch-insertion';
import {
  ScratchReferencePresenceTracker,
  scratchReferenceIdentity,
  type ScratchReferencePresenceTransition,
} from '../../scratchpad/reference-presence';

export type ScratchRefEditorBridge = {
  insert(reference: ComposerScratchReference, leadingText?: string): void;
  remove(reference: ComposerScratchReference, suppressTransition?: boolean): void;
  replace(
    current: ComposerScratchReference,
    replacement: ComposerScratchReference,
  ): boolean;
  reserveInsertion(uploadId: string, displayName: string): boolean;
  resolveInsertion(
    uploadId: string,
    reference: ComposerScratchReference,
    leadingText?: string,
  ): boolean;
  discardInsertion(uploadId: string): boolean;
  getReferences(): ComposerScratchReference[];
  suppressNextRemoval(): void;
};

/** Collect every typed node in the same document order used to serialize the prompt. */
export function $getScratchReferenceOccurrencesInDocumentOrder(): ComposerScratchReference[] {
  const references: ComposerScratchReference[] = [];
  const pending: LexicalNode[] = [...$getRoot().getChildren()].reverse();

  while (pending.length > 0) {
    const node = pending.pop();
    if (!node) continue;
    if (node instanceof ComposerScratchRefNode) {
      references.push(node.getReference());
      continue;
    }
    if ($isElementNode(node)) pending.push(...node.getChildren().reverse());
  }

  return references;
}

/** Return one ordered submission entry per typed Scratchpad identity. */
export function $getScratchReferencesInDocumentOrder(): ComposerScratchReference[] {
  const seen = new Set<string>();
  return $getScratchReferenceOccurrencesInDocumentOrder().filter((reference) => {
    const identity = scratchReferenceIdentity(reference);
    if (seen.has(identity)) return false;
    seen.add(identity);
    return true;
  });
}

export function ScratchRefBridgePlugin({
  onReady,
  onPresenceChange,
  onReferencesChange,
}: {
  onReady: (bridge: ScratchRefEditorBridge | null) => void;
  onPresenceChange?: (transition: ScratchReferencePresenceTransition) => void;
  onReferencesChange?: (references: ComposerScratchReference[]) => void;
}) {
  const [editor] = useLexicalComposerContext();
  const onPresenceChangeRef = useRef(onPresenceChange);
  const onReferencesChangeRef = useRef(onReferencesChange);
  const presenceTrackerRef = useRef(new ScratchReferencePresenceTracker());
  const suppressedAbsentIdentitiesRef = useRef(new Set<string>());
  useLayoutEffect(() => {
    onPresenceChangeRef.current = onPresenceChange;
    onReferencesChangeRef.current = onReferencesChange;
  });

  const insert = useCallback((reference: ComposerScratchReference, leadingText = '') => {
    editor.update(() => {
      $insertScratchReferenceAtSelection(reference, leadingText);
    });
    editor.focus();
  }, [editor]);

  const remove = useCallback((
    reference: ComposerScratchReference,
    suppressTransition = false,
  ) => {
    const identity = scratchReferenceIdentity(reference);
    if (suppressTransition) suppressedAbsentIdentitiesRef.current.add(identity);
    editor.update(() => {
      const pending: LexicalNode[] = [...$getRoot().getChildren()].reverse();
      while (pending.length > 0) {
        const node = pending.pop();
        if (!node) continue;
        if (node instanceof ComposerScratchRefNode) {
          if (scratchReferenceIdentity(node.getReference()) === identity) node.remove();
          continue;
        }
        if ($isElementNode(node)) pending.push(...node.getChildren().reverse());
      }
    }, { discrete: true });
  }, [editor]);

  const replace = useCallback((
    current: ComposerScratchReference,
    replacement: ComposerScratchReference,
  ) => {
    let replaced = false;
    editor.update(() => {
      replaced = $replaceScratchReference(current, replacement);
    }, { discrete: true });
    return replaced;
  }, [editor]);

  const reserveInsertion = useCallback((uploadId: string, displayName: string) => {
    let reserved = false;
    editor.update(() => {
      reserved = $reserveScratchInsertion(uploadId, displayName);
    }, { discrete: true });
    editor.focus();
    return reserved;
  }, [editor]);

  const resolveInsertion = useCallback((
    uploadId: string,
    reference: ComposerScratchReference,
    leadingText = '',
  ) => {
    let resolved = false;
    editor.update(() => {
      resolved = $resolveScratchInsertion(uploadId, reference, leadingText);
    }, { discrete: true });
    return resolved;
  }, [editor]);

  const discardInsertion = useCallback((uploadId: string) => {
    let discarded = false;
    editor.update(() => {
      discarded = $discardScratchInsertion(uploadId);
    }, { discrete: true });
    return discarded;
  }, [editor]);

  const getReferences = useCallback(
    () => editor.getEditorState().read($getScratchReferencesInDocumentOrder),
    [editor],
  );

  const suppressNextRemoval = useCallback(() => {
    for (const identity of presenceTrackerRef.current.presentIdentities()) {
      suppressedAbsentIdentitiesRef.current.add(identity);
    }
  }, []);

  useEffect(() => editor.registerMutationListener(
    ComposerScratchRefNode,
    (mutations) => {
      if (![...mutations.values()].some((mutation) => (
        mutation === 'created' || mutation === 'destroyed'
      ))) return;
      const occurrences = editor.getEditorState().read(
        $getScratchReferenceOccurrencesInDocumentOrder,
      );
      const seen = new Set<string>();
      const references = occurrences.filter((reference) => {
        const identity = scratchReferenceIdentity(reference);
        if (seen.has(identity)) return false;
        seen.add(identity);
        return true;
      });
      onReferencesChangeRef.current?.(references);
      const transitions = presenceTrackerRef.current.reconcile(occurrences);
      const suppressed = suppressedAbsentIdentitiesRef.current;
      for (const transition of transitions) {
        const identity = scratchReferenceIdentity(transition.reference);
        if (!transition.present && suppressed.delete(identity)) continue;
        onPresenceChangeRef.current?.(transition);
      }
      // Suppression is scoped to the immediately following clear/removal
      // batch; never let a no-op suppression hide a later user deletion.
      suppressed.clear();
    },
    { skipInitialization: false },
  ), [editor]);

  useEffect(() => {
    onReferencesChangeRef.current?.(
      editor.getEditorState().read($getScratchReferencesInDocumentOrder),
    );
    return () => onReferencesChangeRef.current?.([]);
  }, [editor]);

  useEffect(() => {
    // Browser Blob uploads cannot be resumed after a renderer restart. The
    // placeholder is persisted only as an insertion anchor for surrounding
    // draft content, then removed without creating a new undo step on mount.
    // Also repair drafts created before Scratch tokens gained a guaranteed
    // left boundary, so an already-attached item can be retried safely.
    editor.update(() => {
      $discardRestoredScratchInsertions();
      $normalizeScratchReferenceTokenBoundaries();
    }, {
      discrete: true,
      tag: 'history-merge',
    });
  }, [editor]);

  useEffect(() => {
    onReady({
      insert,
      remove,
      replace,
      reserveInsertion,
      resolveInsertion,
      discardInsertion,
      getReferences,
      suppressNextRemoval,
    });
    return () => onReady(null);
  }, [
    discardInsertion,
    getReferences,
    insert,
    onReady,
    remove,
    replace,
    reserveInsertion,
    resolveInsertion,
    suppressNextRemoval,
  ]);

  return null;
}
