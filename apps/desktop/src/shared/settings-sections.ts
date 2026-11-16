/**
 * Every Settings section, by the id its route takes (`/settings?section=…`).
 * The Settings page lists them, and the app menu's Settings menu opens them.
 */
export const SETTINGS_SECTIONS = [
  'account',
  'appearance',
  'pet',
  'customization',
  'memory',
  'llms',
  'agents',
  'integrations',
  'terminal',
  'shortcuts',
  'recycle-bin',
  'runtime-manager',
  'logs',
  'storage',
  'installations',
  'experimental',
  'advanced',
] as const;

export type SettingsSection = (typeof SETTINGS_SECTIONS)[number];

const SECTION_SET: ReadonlySet<string> = new Set(SETTINGS_SECTIONS);

export function isSettingsSection(value: unknown): value is SettingsSection {
  return typeof value === 'string' && SECTION_SET.has(value);
}

/** The route for Settings, open at `section` when given. */
export function settingsPath(section?: SettingsSection): string {
  return section ? `/settings?section=${section}` : '/settings';
}
