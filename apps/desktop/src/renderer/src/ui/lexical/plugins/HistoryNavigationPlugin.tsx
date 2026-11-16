/**
 * ↑/↓ history navigation that preserves native caret movement while editing.
 * History starts only from an empty draft. Once an entry is recalled, ↑/↓
 * advances history only at the document's start/end boundary.
 */

import { useEffect, useRef } from 'react';
import { useLexicalComposerContext } from '@lexical/react/LexicalComposerContext';
import type { Transformer } from '@lexical/markdown';
import {
  COMMAND_PRIORITY_EDITOR,
  KEY_ARROW_DOWN_COMMAND,
  KEY_ARROW_UP_COMMAND,
  type LexicalEditor,
} from 'lexical';

import { $replaceRootText, readEditorMarkdown } from '../editor-state';
import {
  HISTORY_NAVIGATION_UPDATE_TAG,
  readHistoryNavigationContext,
  resolveHistoryNavigation,
  shouldResetHistoryNavigation,
  type HistoryNavigationDirection,
} from '../history-navigation';

type HistoryNavigationPluginProps = {
  /** Ordered oldest→newest. Empty array disables history navigation. */
  history: string[];
  /**
   * Entries are stashed/re-parsed as markdown with this transformer set,
   * so recalled entries render styled.
   */
  transformers: Transformer[];
  /** Stable getter; while true, arrow keys are left to other consumers. */
  shouldDefer?: () => boolean;
};

export function HistoryNavigationPlugin({
  history,
  transformers,
  shouldDefer,
}: HistoryNavigationPluginProps) {
  const [editor] = useLexicalComposerContext();
  const cursorRef = useRef<number | null>(null); // null = showing draft
  const draftRef = useRef<string>('');

  useEffect(() => {
    if (history.length === 0) return;

    const handleArrow = (
      direction: HistoryNavigationDirection,
      event: KeyboardEvent | null,
    ) => {
      if (shouldDefer?.()) return false;
      if (
        event &&
        (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey)
      ) {
        return false;
      }

      const context = readHistoryNavigationContext(
        editor.getEditorState(),
        direction,
      );
      if (!context) return false;

      const action = resolveHistoryNavigation({
        direction,
        cursor: cursorRef.current,
        historyLength: history.length,
        ...context,
      });

      if (action.type === 'none') return false;
      event?.preventDefault();

      if (action.type === 'show-history') {
        if (cursorRef.current === null) {
          draftRef.current = readEditorMarkdown(editor, transformers);
        }
        cursorRef.current = action.cursor;
        replaceText(editor, history[action.historyIndex], transformers);
      } else {
        cursorRef.current = null;
        replaceText(editor, draftRef.current, transformers);
        draftRef.current = '';
      }
      return true;
    };

    const unregisterUp = editor.registerCommand<KeyboardEvent | null>(
      KEY_ARROW_UP_COMMAND,
      (event) => handleArrow('up', event),
      COMMAND_PRIORITY_EDITOR,
    );
    const unregisterDown = editor.registerCommand<KeyboardEvent | null>(
      KEY_ARROW_DOWN_COMMAND,
      (event) => handleArrow('down', event),
      COMMAND_PRIORITY_EDITOR,
    );

    // Selection-only updates keep the active history entry. Actual user edits
    // turn recalled content into a new draft; tagged history replacements do
    // not reset the cursor that initiated them.
    const unregisterUpdates = editor.registerUpdateListener((payload) => {
      if (!shouldResetHistoryNavigation(payload)) return;
      cursorRef.current = null;
      draftRef.current = '';
    });

    return () => {
      unregisterUp();
      unregisterDown();
      unregisterUpdates();
    };
  }, [editor, history, transformers, shouldDefer]);

  return null;
}

function replaceText(editor: LexicalEditor, text: string, transformers: Transformer[]) {
  editor.update(
    () => {
      $replaceRootText(text, transformers);
    },
    { tag: HISTORY_NAVIGATION_UPDATE_TAG },
  );
}
