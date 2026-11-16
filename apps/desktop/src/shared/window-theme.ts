/**
 * What the renderer tells the window about its theme, as T3 Code's desktop
 * bridge `setTheme` does: which appearance the native chrome (scrollbars,
 * menus, vibrancy) follows, and the colour the window paints before the page
 * does, so a light theme never opens on a dark frame.
 */
export type WindowThemeState = {
  source: 'light' | 'dark' | 'system';
  /** `#rrggbb`. */
  background: string;
};

export function parseWindowThemeState(value: unknown): WindowThemeState | null {
  if (!value || typeof value !== 'object') return null;
  const { source, background } = value as Partial<WindowThemeState>;
  if (source !== 'light' && source !== 'dark' && source !== 'system') return null;
  if (typeof background !== 'string' || !/^#[0-9a-f]{6}$/i.test(background)) return null;
  return { source, background: background.toLowerCase() };
}
