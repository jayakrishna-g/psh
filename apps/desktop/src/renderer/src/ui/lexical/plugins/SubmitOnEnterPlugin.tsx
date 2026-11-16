/**
 * Enter submits the markdown-serialized document; Shift+Enter still inserts
 * a newline. Cmd/Ctrl+Enter submits with `alternate` set (the composer queues
 * a message it would otherwise steer into a running turn). Registers at COMMAND_PRIORITY_HIGH so it wins over
 * `@lexical/rich-text`'s EDITOR-priority Enter handler — otherwise that
 * would insert a paragraph and submit would never run. A `shouldDefer`
 * gate lets lower-priority consumers (e.g. a typeahead popover accepting
 * its highlighted option) claim the key instead.
 */

import { useEffect, useRef } from 'react';
import { useLexicalComposerContext } from '@lexical/react/LexicalComposerContext';
import type { Transformer } from '@lexical/markdown';
import { COMMAND_PRIORITY_HIGH, KEY_ENTER_COMMAND } from 'lexical';

import { $replaceRootText, readEditorMarkdown } from '../editor-state';

export type SubmitOptions = {
  /** Submitted with Cmd/Ctrl held: the alternate action. */
  alternate: boolean;
};

type SubmitOnEnterPluginProps = {
  /** Return `false` to reject the submit and keep the document intact. */
  onSubmit: (text: string, options?: SubmitOptions) => boolean | void | Promise<boolean | void>;
  /** Runs immediately before the accepted document is cleared. */
  onAcceptedSubmit?: () => void;
  /** Transformer set used to serialize the submitted markdown. */
  transformers: Transformer[];
  /**
   * Re-evaluated at keystroke time. Pass a stable, ref-backed getter so
   * the command handler does not re-register on every open/close of the
   * deferred-to UI.
   */
  shouldDefer?: () => boolean;
};

export function SubmitOnEnterPlugin({
  onSubmit,
  onAcceptedSubmit,
  transformers,
  shouldDefer,
}: SubmitOnEnterPluginProps) {
  const [editor] = useLexicalComposerContext();
  const submitInFlightRef = useRef(false);

  useEffect(() => {
    const documentFingerprint = () => JSON.stringify(editor.getEditorState().toJSON());
    const clearAcceptedDocument = (submittedFingerprint: string) => {
      // Submission acknowledgement can arrive after the user edited the
      // draft. Clear only the exact document that was admitted; newer text or
      // typed reference nodes belong to the next message.
      if (documentFingerprint() !== submittedFingerprint) return;
      onAcceptedSubmit?.();
      editor.update(() => {
        $replaceRootText('', transformers);
      });
    };

    return editor.registerCommand<KeyboardEvent | null>(
      KEY_ENTER_COMMAND,
      (event) => {
        if (event?.shiftKey) {
          return false; // let Lexical insert a newline
        }
        if (shouldDefer?.()) {
          return false; // let the deferred-to handler (lower priority) claim it
        }
        if (event) event.preventDefault();
        if (submitInFlightRef.current) return true;
        // Serialize as markdown so submitted text round-trips through
        // markdown renderers downstream.
        const text = readEditorMarkdown(editor, transformers);
        const submittedFingerprint = documentFingerprint();
        const alternate = Boolean(event?.metaKey || event?.ctrlKey);
        let accepted: ReturnType<typeof onSubmit>;
        try {
          accepted = onSubmit(text, { alternate });
        } catch (error) {
          submitInFlightRef.current = false;
          throw error;
        }
        if (accepted instanceof Promise) {
          submitInFlightRef.current = true;
          void accepted.then((resolved) => {
            submitInFlightRef.current = false;
            if (resolved === false) return;
            clearAcceptedDocument(submittedFingerprint);
          }).catch(() => {
            submitInFlightRef.current = false;
            // The submit owner renders the transport error; retain this draft.
          });
          return true;
        }
        if (accepted === false) return true;
        clearAcceptedDocument(submittedFingerprint);
        return true;
      },
      COMMAND_PRIORITY_HIGH,
    );
  }, [editor, onAcceptedSubmit, onSubmit, shouldDefer, transformers]);

  return null;
}
