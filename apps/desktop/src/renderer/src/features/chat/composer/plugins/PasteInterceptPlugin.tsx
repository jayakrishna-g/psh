import { useEffect } from 'react';
import { useLexicalComposerContext } from '@lexical/react/LexicalComposerContext';
import { COMMAND_PRIORITY_HIGH, PASTE_COMMAND } from 'lexical';

/**
 * Runs the composer's paste rules ahead of the rich-text paste, which
 * otherwise inserts the clipboard first. Lexical handles paste natively, so a
 * React `onPaste` on the editor only sees the event once the text is already
 * in: long pastes landed inline instead of in the scratchpad.
 *
 * `onPaste` returns true when it takes the paste. It runs inside the editor's
 * command update, so anything that edits the document must wait until the
 * command is done.
 */
export function PasteInterceptPlugin({ onPaste }: { onPaste: (event: ClipboardEvent) => boolean }) {
  const [editor] = useLexicalComposerContext();
  useEffect(() => editor.registerCommand(
    PASTE_COMMAND,
    // Keyboard and input events carry no clipboard; rich text handles those.
    (event) => 'clipboardData' in event && onPaste(event),
    COMMAND_PRIORITY_HIGH,
  ), [editor, onPaste]);
  return null;
}
