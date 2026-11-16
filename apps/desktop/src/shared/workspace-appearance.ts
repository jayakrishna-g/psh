/**
 * Workspace appearance: the user-chosen sidebar identity of a project.
 *
 * Desktop owns it (electron-store), exactly like the workspace label; Runtime
 * never sees it. Main normalizes every write against this vocabulary so a
 * stale or hand-edited store can never ask the renderer to draw an unknown
 * glyph, and the renderer maps the ids onto its icon set.
 */

export const WORKSPACE_ICON_IDS = [
  'folder',
  'folder-code',
  'folder-git',
  'code',
  'terminal',
  'git-branch',
  'workflow',
  'blocks',
  'box',
  'package',
  'layers',
  'puzzle',
  'database',
  'server',
  'cloud',
  'globe',
  'cpu',
  'smartphone',
  'monitor',
  'bot',
  'brain',
  'sparkles',
  'atom',
  'flask',
  'microscope',
  'chart-line',
  'chart-bar',
  'target',
  'rocket',
  'zap',
  'flame',
  'shield',
  'lock',
  'key',
  'wrench',
  'hammer',
  'bug',
  'book',
  'notebook',
  'file-text',
  'pen',
  'palette',
  'image',
  'camera',
  'film',
  'music',
  'gamepad',
  'graduation-cap',
  'briefcase',
  'users',
  'house',
  'car',
  'compass',
  'map',
  'mountain',
  'leaf',
  'sun',
  'moon',
  'coffee',
  'heart',
  'star',
  'anchor',
] as const;

export type WorkspaceIconId = (typeof WORKSPACE_ICON_IDS)[number];

export const WORKSPACE_COLOR_IDS = [
  'slate',
  'red',
  'orange',
  'amber',
  'lime',
  'green',
  'teal',
  'sky',
  'blue',
  'indigo',
  'violet',
  'pink',
] as const;

export type WorkspaceColorId = (typeof WORKSPACE_COLOR_IDS)[number];

/** An emoji icon is stored with this prefix so it can never collide with an id. */
export const WORKSPACE_EMOJI_ICON_PREFIX = 'emoji:';

export type WorkspaceEmojiIcon = `${typeof WORKSPACE_EMOJI_ICON_PREFIX}${string}`;

export type WorkspaceAppearance = {
  /** A curated icon id, or `emoji:<glyph>` for a single emoji. */
  icon?: WorkspaceIconId | WorkspaceEmojiIcon;
  color?: WorkspaceColorId;
};

/** Fields a workspace edit may change. `appearance: null` resets to default. */
export type WorkspaceEditPatch = {
  label?: string;
  appearance?: WorkspaceAppearance | null;
};

const ICON_IDS: ReadonlySet<string> = new Set(WORKSPACE_ICON_IDS);
const COLOR_IDS: ReadonlySet<string> = new Set(WORKSPACE_COLOR_IDS);
// One emoji, optionally joined (ZWJ) or modified. Generous enough for flags and
// skin tones, strict enough that ordinary words or markup are rejected.
const EMOJI_GLYPH_RE = /^(?:\p{Extended_Pictographic}|\p{Regional_Indicator})(?:[\u{FE0F}\u{200D}\p{Emoji_Modifier}\p{Extended_Pictographic}\p{Regional_Indicator}\u{E0020}-\u{E007F}])*$/u;
const MAX_EMOJI_LENGTH = 16;

export function isWorkspaceIconId(value: unknown): value is WorkspaceIconId {
  return typeof value === 'string' && ICON_IDS.has(value);
}

export function isWorkspaceColorId(value: unknown): value is WorkspaceColorId {
  return typeof value === 'string' && COLOR_IDS.has(value);
}

/** Returns the glyph of an `emoji:` icon, or null for curated/unknown icons. */
export function workspaceEmojiGlyph(icon: string | null | undefined): string | null {
  if (!icon?.startsWith(WORKSPACE_EMOJI_ICON_PREFIX)) return null;
  const glyph = icon.slice(WORKSPACE_EMOJI_ICON_PREFIX.length);
  return isWorkspaceEmojiGlyph(glyph) ? glyph : null;
}

export function isWorkspaceEmojiGlyph(value: string): boolean {
  const glyph = value.trim();
  return glyph.length > 0 && glyph.length <= MAX_EMOJI_LENGTH && EMOJI_GLYPH_RE.test(glyph);
}

export function workspaceEmojiIcon(glyph: string): WorkspaceEmojiIcon | null {
  const trimmed = glyph.trim();
  return isWorkspaceEmojiGlyph(trimmed) ? `${WORKSPACE_EMOJI_ICON_PREFIX}${trimmed}` : null;
}

/**
 * Drops anything outside the vocabulary. Returns undefined when nothing
 * valid remains, so callers can delete the field instead of storing `{}`.
 */
export function normalizeWorkspaceAppearance(value: unknown): WorkspaceAppearance | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const record = value as Record<string, unknown>;
  const next: WorkspaceAppearance = {};
  if (isWorkspaceIconId(record.icon)) {
    next.icon = record.icon;
  } else if (typeof record.icon === 'string' && workspaceEmojiGlyph(record.icon)) {
    next.icon = record.icon as WorkspaceEmojiIcon;
  }
  if (isWorkspaceColorId(record.color)) next.color = record.color;
  return next.icon || next.color ? next : undefined;
}

export function workspaceAppearanceEquals(
  left: WorkspaceAppearance | null | undefined,
  right: WorkspaceAppearance | null | undefined,
): boolean {
  return (left?.icon ?? null) === (right?.icon ?? null)
    && (left?.color ?? null) === (right?.color ?? null);
}

/**
 * Validates an untrusted edit request from IPC. Throws on a malformed label;
 * appearance is normalized (unknown values dropped) rather than rejected.
 */
export function parseWorkspaceEditPatch(value: unknown): WorkspaceEditPatch {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('Workspace edit must be an object.');
  }
  const record = value as Record<string, unknown>;
  const patch: WorkspaceEditPatch = {};
  if (record.label !== undefined) {
    if (typeof record.label !== 'string' || !record.label.trim()) {
      throw new Error('Workspace name cannot be empty.');
    }
    patch.label = record.label.trim();
  }
  if (record.appearance !== undefined) {
    patch.appearance = record.appearance === null
      ? null
      : normalizeWorkspaceAppearance(record.appearance) ?? null;
  }
  return patch;
}

/**
 * Applies an edit to a stored record. Pure: the caller persists the result.
 * An empty appearance is removed from the record rather than stored as `{}`.
 */
export function applyWorkspaceEditPatch<T extends { label: string; updatedAt: string; appearance?: WorkspaceAppearance }>(
  workspace: T,
  patch: WorkspaceEditPatch,
  now: string,
): T {
  const next: T = { ...workspace, updatedAt: now };
  if (patch.label !== undefined) {
    const label = patch.label.trim();
    if (!label) throw new Error('Workspace name cannot be empty.');
    next.label = label;
  }
  if (patch.appearance !== undefined) {
    const appearance = patch.appearance === null
      ? undefined
      : normalizeWorkspaceAppearance(patch.appearance);
    if (appearance) {
      next.appearance = appearance;
    } else {
      delete next.appearance;
    }
  }
  return next;
}
