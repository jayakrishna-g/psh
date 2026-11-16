/**
 * Tab fills an empty editor with the suggestion its placeholder offers, caret
 * at the end, ready to edit or send. Shift+Tab, a started draft, or a picker
 * that owns Tab (`shouldDefer`) leaves the key alone. Lexical sends no
 * KEY_TAB_COMMAND for Tab with Ctrl, Alt, or Meta, so those shortcuts are
 * never taken.
 */

import { useEffect } from 'react';
import { useLexicalComposerContext } from '@lexical/react/LexicalComposerContext';
import type { Transformer } from '@lexical/markdown';
import { COMMAND_PRIORITY_HIGH, KEY_TAB_COMMAND, type LexicalEditor } from 'lexical';

import { $isEmptyDocument, $replaceRootText } from '../editor-state';

type AcceptSuggestionOptions = {
  /** Parsed as markdown, like a recalled message. */
  suggestion: string;
  transformers: Transformer[];
  /** Re-evaluated at keystroke time; true while another consumer owns Tab. */
  shouldDefer?: () => boolean;
};

export function registerAcceptSuggestion(
  editor: LexicalEditor,
  { suggestion, transformers, shouldDefer }: AcceptSuggestionOptions,
): () => void {
  return editor.registerCommand<KeyboardEvent | null>(
    KEY_TAB_COMMAND,
    (event) => {
      if (event?.shiftKey || shouldDefer?.() || !$isEmptyDocument()) return false;
      event?.preventDefault();
      $replaceRootText(suggestion, transformers);
      return true;
    },
    COMMAND_PRIORITY_HIGH,
  );
}

type AcceptSuggestionPluginProps = Omit<AcceptSuggestionOptions, 'suggestion'> & {
  suggestion: string | null | undefined;
};

export function AcceptSuggestionPlugin({
  suggestion,
  transformers,
  shouldDefer,
}: AcceptSuggestionPluginProps) {
  const [editor] = useLexicalComposerContext();

  useEffect(() => {
    if (!suggestion) return undefined;
    return registerAcceptSuggestion(editor, { suggestion, transformers, shouldDefer });
  }, [editor, shouldDefer, suggestion, transformers]);

  return null;
}
