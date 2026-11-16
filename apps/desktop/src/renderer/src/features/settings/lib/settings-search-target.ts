import { createContext, useContext } from 'react';

/** The DOM id a setting's row or section carries. */
export function settingElementId(searchId: string) {
  return `setting-${searchId}`;
}

/** Scrolls a setting into the middle of the page, focuses it and pulses it. */
export function revealSettingsTarget(target: HTMLElement) {
  const reducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  target.scrollIntoView({ behavior: reducedMotion ? 'auto' : 'smooth', block: 'center' });
  target.focus({ preventScroll: true });
  target.classList.remove('settings-search-target-pulse');
  if (reducedMotion) return;
  void target.offsetWidth;
  target.classList.add('settings-search-target-pulse');
  target.addEventListener('blur', () => target.classList.remove('settings-search-target-pulse'), { once: true });
}

/** Which setting a search is heading for, and how its row reports it found. */
export const SearchTargetContext = createContext<{ targetId: string | null; onTargetHandled: () => void }>({
  targetId: null,
  onTargetHandled: () => {},
});

/** The setting a search is heading for, for sections that hide it behind a switch. */
export function useSettingsSearchTargetId(): string | null {
  return useContext(SearchTargetContext).targetId;
}
