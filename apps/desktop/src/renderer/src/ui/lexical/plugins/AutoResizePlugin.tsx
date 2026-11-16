/**
 * Auto-resize: grows the content-editable with its content and caps it at
 * `maxHeight`; the rich-text surface handles its own scrolling once it
 * exceeds the cap.
 */

import { useEffect } from 'react';
import { useLexicalComposerContext } from '@lexical/react/LexicalComposerContext';

export function AutoResizePlugin({ maxHeight }: { maxHeight: number }) {
  const [editor] = useLexicalComposerContext();

  useEffect(() => {
    let observer: MutationObserver | null = null;
    const detach = () => {
      observer?.disconnect();
      observer = null;
    };
    const unregister = editor.registerRootListener((root) => {
      detach();
      if (!root) return;
      const resize = () => {
        root.style.height = 'auto';
        root.style.height = `${Math.min(root.scrollHeight, maxHeight)}px`;
      };
      observer = new MutationObserver(resize);
      observer.observe(root, { childList: true, subtree: true, characterData: true });
      resize();
    });
    return () => {
      unregister();
      detach();
    };
  }, [editor, maxHeight]);

  return null;
}
