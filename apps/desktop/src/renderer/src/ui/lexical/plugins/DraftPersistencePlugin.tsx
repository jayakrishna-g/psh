/**
 * Debounced draft persistence — tier 2 of the editor's two-tier change
 * pipeline (tier 1 is the core's cheap per-edit `onTextChange`).
 * Serializing the document walks the full node tree, so it runs once per
 * typing pause instead of once per keystroke; unmount and external
 * flushes cover the moments a draft must be current (e.g. chat switch,
 * app close/hide). Scoped deletion can discard pending work so teardown does
 * not recreate a removed draft.
 *
 * Drafts persist explicitly marked native editor state so everything — markdown
 * shortcuts AND custom decorator nodes — restores losslessly
 * (facebook/lexical#1937); the core's `initialText` accepts the payload
 * back. An empty document maps to `''` so stores can drop the entry
 * instead of keeping an empty-doc JSON blob.
 */

import { useCallback, useEffect, useRef } from 'react';
import { useLexicalComposerContext } from '@lexical/react/LexicalComposerContext';
import { OnChangePlugin } from '@lexical/react/LexicalOnChangePlugin';

import { readSerializedEditorDraft } from '../editor-state';

export const DRAFT_SERIALIZE_DEBOUNCE_MS = 500;

type DraftPersistencePluginProps = {
  /** Receives serialized editor-state JSON, or `''` when the document is empty. */
  onDraftChange: (text: string) => void;
  /**
   * Lets external lifecycle handling flush pending state before persistence
   * or discard it before chat/workspace deletion. Must return an unregister
   * function.
   */
  registerLifecycle?: (flush: () => void, discard: () => void) => () => void;
  debounceMs?: number;
};

export function DraftPersistencePlugin({
  onDraftChange,
  registerLifecycle,
  debounceMs = DRAFT_SERIALIZE_DEBOUNCE_MS,
}: DraftPersistencePluginProps) {
  const [editor] = useLexicalComposerContext();

  const onDraftChangeRef = useRef(onDraftChange);
  useEffect(() => {
    onDraftChangeRef.current = onDraftChange;
  }, [onDraftChange]);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const dirtyRef = useRef(false);
  const discardedRef = useRef(false);

  const cancelTimer = useCallback(() => {
    if (timerRef.current === null) return;
    clearTimeout(timerRef.current);
    timerRef.current = null;
  }, []);

  // The timer fires against the editor's *current* state, so a flush after
  // a submit-clear naturally serializes the emptied document rather than
  // resurrecting stale text.
  const serialize = useCallback(() => {
    cancelTimer();
    if (discardedRef.current) return;
    dirtyRef.current = false;
    onDraftChangeRef.current(readSerializedEditorDraft(editor));
  }, [cancelTimer, editor]);

  const schedule = useCallback(() => {
    if (discardedRef.current) return;
    dirtyRef.current = true;
    cancelTimer();
    timerRef.current = setTimeout(serialize, debounceMs);
  }, [cancelTimer, serialize, debounceMs]);

  const flush = useCallback(() => {
    if (discardedRef.current || !dirtyRef.current) return;
    serialize();
  }, [serialize]);

  const discard = useCallback(() => {
    discardedRef.current = true;
    dirtyRef.current = false;
    cancelTimer();
  }, [cancelTimer]);

  // Persist the outgoing document before teardown (consumers remount the
  // editor to swap documents) so nothing typed in the last debounce window
  // is lost.
  useEffect(() => flush, [flush]);

  useEffect(
    () => registerLifecycle?.(flush, discard),
    [discard, flush, registerLifecycle],
  );

  return <OnChangePlugin onChange={schedule} ignoreSelectionChange />;
}
