/**
 * Font preferences — font family only.
 *
 * Font size is no longer user-configurable: the body anchor is set to 14px in
 * globals.css and the Tailwind scale in globals.css's @theme derives from there.
 * If we ever bring back a size picker, restore the FONT_SIZES + applyFontSize
 * pair and route them through `--font-size-base` again.
 */

export interface FontOption {
  name: string;
  label: string;
  /** The option's own families, most preferred first; `fontStack` adds the rest. */
  value: string;
}

/**
 * Three choices compose each stack: the interface or code font carries Latin,
 * the Chinese font carries Han characters, and generic families come last. The
 * browser takes each character from the first family that has it, so Geist
 * with LXGW WenKai reads as both at once, and naming the Simplified Chinese
 * fonts keeps Han glyphs in their Simplified forms rather than a Japanese
 * fallback's.
 */
export function fontStack(option: FontOption, chinese: FontOption, fallback: string): string {
  return `${option.value}, ${chinese.value}, ${fallback}`;
}

export const SANS_FALLBACK = 'system-ui, ui-sans-serif, sans-serif';
export const MONO_FALLBACK = "ui-monospace, 'SF Mono', Menlo, Consolas, monospace";

export const SANS_FONTS: FontOption[] = [
  { name: 'geist', label: 'Geist Sans', value: "'Geist Variable'" },
  { name: 'inter-variable', label: 'Inter', value: "'Inter Variable'" },
  { name: 'ibm-plex-sans', label: 'IBM Plex Sans', value: "'IBM Plex Sans Variable'" },
  { name: 'dm-sans', label: 'DM Sans', value: "'DM Sans Variable'" },
  { name: 'manrope', label: 'Manrope', value: "'Manrope Variable'" },
  { name: 'figtree', label: 'Figtree', value: "'Figtree Variable'" },
  { name: 'plus-jakarta-sans', label: 'Plus Jakarta Sans', value: "'Plus Jakarta Sans Variable'" },
  { name: 'space-grotesk', label: 'Space Grotesk', value: "'Space Grotesk Variable'" },
  {
    name: 'system-ui',
    label: 'System UI',
    value: "-apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, 'Helvetica Neue', Arial",
  },
];

export const MONO_FONTS: FontOption[] = [
  { name: 'geist-mono', label: 'Geist Mono', value: "'Geist Mono Variable'" },
  { name: 'jetbrains-mono', label: 'JetBrains Mono', value: "'JetBrains Mono Variable'" },
  { name: 'fira-code', label: 'Fira Code', value: "'Fira Code Variable'" },
  { name: 'ibm-plex-mono', label: 'IBM Plex Mono', value: "'IBM Plex Mono'" },
  { name: 'source-code-pro', label: 'Source Code Pro', value: "'Source Code Pro Variable'" },
  { name: 'cascadia-code', label: 'Cascadia Code', value: "'Cascadia Code Variable'" },
  { name: 'system-mono', label: 'System Mono', value: "ui-monospace, 'SF Mono', 'Cascadia Code', Consolas" },
];

/** Chinese: the system's Simplified Chinese fonts, or the bundled LXGW WenKai. */
export const CJK_FONTS: FontOption[] = [
  {
    name: 'system-cjk',
    label: 'System (PingFang / YaHei)',
    value: "'PingFang SC', 'Hiragino Sans GB', 'Microsoft YaHei', 'Noto Sans CJK SC', 'Source Han Sans SC'",
  },
  {
    name: 'lxgw-wenkai',
    label: 'LXGW WenKai 霞鹜文楷',
    value: "'LXGW WenKai', 'PingFang SC', 'Microsoft YaHei'",
  },
];

const STORAGE_KEYS = {
  sansFont: 'cairnly-desktop-font-sans',
  monoFont: 'cairnly-desktop-font-mono',
  cjkFont: 'cairnly-desktop-font-cjk',
  textSize: 'cairnly-desktop-text-size',
  fontSmoothing: 'cairnly-desktop-font-smoothing',
  codeSize: 'cairnly-desktop-code-size',
} as const;

/**
 * Interface text size, as T3 Code's: the root size in px that every
 * rem-based size follows, so the whole interface scales with it.
 */
export const MIN_INTERFACE_TEXT_SIZE = 12;
export const MAX_INTERFACE_TEXT_SIZE = 20;
export const DEFAULT_INTERFACE_TEXT_SIZE = 16;
/** The sizes offered, one per px. */
export const INTERFACE_TEXT_SIZES = Array.from(
  { length: MAX_INTERFACE_TEXT_SIZE - MIN_INTERFACE_TEXT_SIZE + 1 },
  (_, index) => MIN_INTERFACE_TEXT_SIZE + index,
);
/** The earlier presets, kept as the size each one meant. */
const LEGACY_TEXT_SIZES: Record<string, number> = { compact: 15, default: 16, comfortable: 17 };

export const DEFAULT_FONT_PREFS = {
  sansFont: 'geist',
  monoFont: 'geist-mono',
  cjkFont: 'system-cjk',
} as const;
const DEFAULTS = DEFAULT_FONT_PREFS;

/**
 * Earlier defaults, moved to today's once. The move used to run on every read,
 * so choosing Plus Jakarta Sans, System UI (then stored as `inter`) or
 * JetBrains Mono reverted at the next start; the marker makes it one-time.
 */
const LEGACY_DEFAULT_SANS_FONTS = new Set(['plus-jakarta-sans', 'inter']);
const LEGACY_DEFAULT_MONO_FONTS = new Set(['jetbrains-mono']);
const LEGACY_MIGRATION_KEY = 'cairnly-desktop-font-defaults-migrated';

function read(key: string, fallback: string): string {
  try {
    return localStorage.getItem(key) || fallback;
  } catch {
    return fallback;
  }
}

function write(key: string, value: string): void {
  try {
    localStorage.setItem(key, value);
  } catch {
    // noop
  }
}

export function getSavedFontPrefs() {
  let sansFont = read(STORAGE_KEYS.sansFont, DEFAULTS.sansFont);
  let monoFont = read(STORAGE_KEYS.monoFont, DEFAULTS.monoFont);

  if (read(LEGACY_MIGRATION_KEY, '') !== 'true') {
    if (LEGACY_DEFAULT_SANS_FONTS.has(sansFont)) {
      sansFont = DEFAULTS.sansFont;
      write(STORAGE_KEYS.sansFont, sansFont);
    }
    if (LEGACY_DEFAULT_MONO_FONTS.has(monoFont)) {
      monoFont = DEFAULTS.monoFont;
      write(STORAGE_KEYS.monoFont, monoFont);
    }
    write(LEGACY_MIGRATION_KEY, 'true');
  }

  return {
    sansFont,
    monoFont,
    cjkFont: read(STORAGE_KEYS.cjkFont, DEFAULTS.cjkFont),
  };
}

export function saveFontPref(key: keyof typeof STORAGE_KEYS, name: string): void {
  write(STORAGE_KEYS[key], name);
}

/** True for a storage key that holds one of the font choices. */
export function isFontStorageKey(key: string | null): boolean {
  return Object.values(STORAGE_KEYS).some((storageKey) => storageKey === key);
}

function resolve<T extends { name: string; value: string }>(
  options: T[],
  name: string,
  fallback: string,
): T {
  return options.find((o) => o.name === name) ?? options.find((o) => o.name === fallback)!;
}

function applyStacks(prefs: { sansFont: string; monoFont: string; cjkFont: string }): void {
  const chinese = resolve(CJK_FONTS, prefs.cjkFont, DEFAULTS.cjkFont);
  const root = document.documentElement;
  root.style.setProperty(
    '--font-sans',
    fontStack(resolve(SANS_FONTS, prefs.sansFont, DEFAULTS.sansFont), chinese, SANS_FALLBACK),
  );
  root.style.setProperty(
    '--font-mono',
    fontStack(resolve(MONO_FONTS, prefs.monoFont, DEFAULTS.monoFont), chinese, MONO_FALLBACK),
  );
}

/** A whole px between the limits; anything else is the default. */
export function clampInterfaceTextSize(value: number): number {
  if (!Number.isFinite(value)) return DEFAULT_INTERFACE_TEXT_SIZE;
  return Math.min(MAX_INTERFACE_TEXT_SIZE, Math.max(MIN_INTERFACE_TEXT_SIZE, Math.round(value)));
}

export function getSavedTextSize(): number {
  const saved = read(STORAGE_KEYS.textSize, '');
  if (Object.hasOwn(LEGACY_TEXT_SIZES, saved)) return LEGACY_TEXT_SIZES[saved]!;
  return saved ? clampInterfaceTextSize(Number(saved)) : DEFAULT_INTERFACE_TEXT_SIZE;
}

export function applyTextSize(px: number = getSavedTextSize()): void {
  const size = clampInterfaceTextSize(px);
  document.documentElement.style.fontSize = size === 16 ? '' : `${size}px`;
}

export function saveTextSize(px: number): void {
  const size = clampInterfaceTextSize(px);
  write(STORAGE_KEYS.textSize, String(size));
  applyTextSize(size);
}

/**
 * Code text size, as T3 Code's: absolute px for code blocks, inline code,
 * diffs and file previews, so it does not scale twice with the interface size.
 */
export const MIN_CODE_TEXT_SIZE = 10;
export const MAX_CODE_TEXT_SIZE = 18;
export const DEFAULT_CODE_TEXT_SIZE = 13;
export const CODE_TEXT_SIZES = Array.from(
  { length: MAX_CODE_TEXT_SIZE - MIN_CODE_TEXT_SIZE + 1 },
  (_, index) => MIN_CODE_TEXT_SIZE + index,
);

export function clampCodeTextSize(value: number): number {
  if (!Number.isFinite(value)) return DEFAULT_CODE_TEXT_SIZE;
  return Math.min(MAX_CODE_TEXT_SIZE, Math.max(MIN_CODE_TEXT_SIZE, Math.round(value)));
}

export function getSavedCodeSize(): number {
  const saved = read(STORAGE_KEYS.codeSize, '');
  return saved ? clampCodeTextSize(Number(saved)) : DEFAULT_CODE_TEXT_SIZE;
}

export function applyCodeSize(px: number = getSavedCodeSize()): void {
  const size = `${clampCodeTextSize(px)}px`;
  document.documentElement.style.setProperty('--font-size-code', size);
  document.documentElement.style.setProperty('--diffs-font-size', size);
}

export function saveCodeSize(px: number): void {
  const size = clampCodeTextSize(px);
  write(STORAGE_KEYS.codeSize, String(size));
  applyCodeSize(size);
}

/**
 * Font smoothing, as T3 Code's macOS setting: on (the default) draws text
 * with thinner grayscale antialiasing; off leaves the system's rendering,
 * which some find crisper on a low-resolution display.
 */
export function getSavedFontSmoothing(): boolean {
  return read(STORAGE_KEYS.fontSmoothing, 'on') !== 'off';
}

export function applyFontSmoothing(on: boolean = getSavedFontSmoothing()): void {
  if (on) delete document.documentElement.dataset.fontSmoothing;
  else document.documentElement.dataset.fontSmoothing = 'off';
}

export function saveFontSmoothing(on: boolean): void {
  write(STORAGE_KEYS.fontSmoothing, on ? 'on' : 'off');
  applyFontSmoothing(on);
}

export function applyFontPrefs(): void {
  applyStacks(getSavedFontPrefs());
  applyTextSize();
  applyCodeSize();
  applyFontSmoothing();

  // Defensively clear any previously-set inline base size so the static value
  // from globals.css (14px) takes effect for users upgrading from the era when
  // this was user-configurable.
  const root = document.documentElement;
  root.style.removeProperty('--font-size-base');
  try {
    localStorage.removeItem('cairnly-desktop-font-size');
  } catch {
    // noop
  }
}

export function applySansFont(name: string): void {
  saveFontPref('sansFont', name);
  applyStacks(getSavedFontPrefs());
}

export function applyMonoFont(name: string): void {
  saveFontPref('monoFont', name);
  applyStacks(getSavedFontPrefs());
}

export function applyCjkFont(name: string): void {
  saveFontPref('cjkFont', name);
  applyStacks(getSavedFontPrefs());
}
