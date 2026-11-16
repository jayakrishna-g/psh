import type { AppearancePreference } from '../../state/preferences-store';

type AppearanceRoot = {
  dataset: DOMStringMap;
  style: Pick<CSSStyleDeclaration, 'setProperty' | 'removeProperty'>;
};

/**
 * Glass opacity and chat width on the document root, as T3 Code's root route
 * sets them (GlassAppearanceSync): `--glass-opacity`, which every glass
 * utility in globals.css mixes by, with the blur switched off once the glass
 * is solid; and `data-chat-width`, which widens `--chat-content-max-width`.
 */
export function applyAppearancePreference(root: AppearanceRoot, appearance: AppearancePreference): void {
  root.style.setProperty('--glass-opacity', `${appearance.glassOpacity}%`);
  if (appearance.glassOpacity === 100) root.style.setProperty('--glass-blur', '0px');
  else root.style.removeProperty('--glass-blur');
  root.dataset.chatWidth = appearance.chatWidth;
}
