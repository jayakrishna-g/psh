import { useEffect } from 'react';

/**
 * Register a global keyboard shortcut.
 * @param key - The key to listen for (e.g. '`', 'k')
 * @param callback - Function to invoke when the shortcut fires
 * @param opts - Modifier keys required (meta = Cmd/Ctrl)
 */
export function useKeyboardShortcut(
  key: string,
  callback: () => void,
  opts: { meta?: boolean; shift?: boolean; alt?: boolean } = {},
) {
  useEffect(() => {
    const handler = (e: KeyboardEvent) => {
      if (opts.meta && !(e.metaKey || e.ctrlKey)) return;
      if (opts.shift && !e.shiftKey) return;
      if (opts.alt && !e.altKey) return;
      if (e.key.toLowerCase() === key.toLowerCase()) {
        e.preventDefault();
        callback();
      }
    };
    window.addEventListener('keydown', handler);
    return () => window.removeEventListener('keydown', handler);
  }, [key, callback, opts.meta, opts.shift, opts.alt]);
}
