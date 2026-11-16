import type { BrowserChromeCommand } from './browser-surface-types.js';
type BrowserKeyInput = {
  type: string;
  key: string;
  meta: boolean;
  control: boolean;
  alt: boolean;
  shift: boolean;
  isComposing?: boolean;
};
export function browserCommandForInput(
  input: BrowserKeyInput,
  platform: string,
): BrowserChromeCommand | null {
  if (input.type !== 'keyDown' || input.alt || input.isComposing) return null;
  if (!(platform === 'darwin' ? input.meta : input.control)) return null;
  const key = input.key.toLowerCase();
  if (key === '+' || key === '=') return 'zoom-in';
  if (key === '-') return 'zoom-out';
  if (key === '0') return 'zoom-reset';
  if (key === 'b' && input.shift) return 'toggle-bookmarks';
  if (input.shift) return null;
  if (key === 'h' && platform !== 'darwin') return 'history';
  return (
    (
      {
        l: 'address',
        f: 'find',
        d: 'bookmark',
        y: 'history',
        t: 'new-tab',
        r: 'reload',
      } as Record<string, BrowserChromeCommand>
    )[key] ?? null
  );
}
