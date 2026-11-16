import { applyFontPrefs, isFontStorageKey } from '@/lib/fonts';
import { isModeStorageKey, reapplySavedMode } from '@/lib/themes';

/**
 * Follow appearance changes made in another window: the Pet window follows
 * Settings in the main one. The light/dark mode and the fonts are kept in
 * their own storage keys, outside the preferences store and its sync, and
 * `storage` fires in every window except the one that wrote.
 */
export function installAppearanceStorageSync(
  target: Pick<Window, 'addEventListener' | 'removeEventListener'>,
): () => void {
  const onStorage = (event: StorageEvent) => {
    if (isModeStorageKey(event.key)) reapplySavedMode();
    else if (isFontStorageKey(event.key)) applyFontPrefs();
  };
  target.addEventListener('storage', onStorage as EventListener);
  return () => target.removeEventListener('storage', onStorage as EventListener);
}
