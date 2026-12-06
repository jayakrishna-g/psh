import {
  parsePatchFiles,
  registerCustomTheme,
  type FileDiffMetadata,
  type ThemeRegistration,
} from '@pierre/diffs';
import pierreDark from '@pierre/theme/pierre-dark';
import pierreLight from '@pierre/theme/pierre-light';
import { withReadableLightSyntax } from '@/lib/theme/readable-syntax';

const FNV_OFFSET_BASIS_32 = 0x811c9dc5;
const FNV_PRIME_32 = 0x01000193;
const SECONDARY_HASH_SEED = 0x9e3779b9;
const SECONDARY_HASH_MULTIPLIER = 0x85ebca6b;

export const CAIRNLY_PIERRE_DARK_THEME = 'cairnly-pierre-dark' as const;
export const CAIRNLY_PIERRE_LIGHT_THEME = 'cairnly-pierre-light' as const;
export type CairnlyPierreThemeName = typeof CAIRNLY_PIERRE_DARK_THEME | typeof CAIRNLY_PIERRE_LIGHT_THEME;

const PIERRE_THEME_REGISTRATION_KEY = Symbol.for('cairnly.pierre-diff-themes.registered');

function withThemeName(
  theme: typeof pierreDark | typeof pierreLight,
  name: CairnlyPierreThemeName,
): ThemeRegistration {
  return { ...theme, name } as ThemeRegistration;
}

// Pierre's bundled theme loaders depend on an optional peer dependency. Use
// app-owned names and static imports so production builds always contain the
// complete theme payloads and the worker pool receives resolved theme objects.
if (!Reflect.get(globalThis, PIERRE_THEME_REGISTRATION_KEY)) {
  registerCustomTheme(CAIRNLY_PIERRE_DARK_THEME, async () =>
    withThemeName(pierreDark, CAIRNLY_PIERRE_DARK_THEME),
  );
  // Light syntax darkened until it reads on every light diff surface (T3's new design).
  registerCustomTheme(CAIRNLY_PIERRE_LIGHT_THEME, async () =>
    withThemeName(withReadableLightSyntax(pierreLight), CAIRNLY_PIERRE_LIGHT_THEME),
  );
  Reflect.set(globalThis, PIERRE_THEME_REGISTRATION_KEY, true);
}

export function resolveDiffThemeName(): CairnlyPierreThemeName {
  return document.documentElement.classList.contains('dark')
    ? CAIRNLY_PIERRE_DARK_THEME
    : CAIRNLY_PIERRE_LIGHT_THEME;
}

export function fnv1a32(
  input: string,
  seed = FNV_OFFSET_BASIS_32,
  multiplier = FNV_PRIME_32,
): number {
  let hash = seed >>> 0;
  for (let index = 0; index < input.length; index += 1) {
    hash ^= input.charCodeAt(index);
    hash = Math.imul(hash, multiplier) >>> 0;
  }
  return hash >>> 0;
}

export function buildPatchCacheKey(patch: string, scope = 'git-panel'): string {
  const normalizedPatch = patch.trim();
  const primary = fnv1a32(normalizedPatch).toString(36);
  const secondary = fnv1a32(
    normalizedPatch,
    SECONDARY_HASH_SEED,
    SECONDARY_HASH_MULTIPLIER,
  ).toString(36);
  return `${scope}:${normalizedPatch.length}:${primary}:${secondary}`;
}

export type RenderablePatch =
  | { kind: 'files'; files: FileDiffMetadata[] }
  | { kind: 'raw'; text: string; reason: string };

export function resolveFileDiffPath(fileDiff: FileDiffMetadata): string {
  const raw = fileDiff.name ?? fileDiff.prevName ?? '';
  if (raw.startsWith('a/') || raw.startsWith('b/')) return raw.slice(2);
  return raw;
}

export function parseRenderablePatch(
  patch: string | undefined,
  cacheScope = 'git-panel',
): RenderablePatch | null {
  if (!patch) return null;
  const normalizedPatch = patch.trim();
  if (!normalizedPatch) return null;

  try {
    const parsed = parsePatchFiles(normalizedPatch, buildPatchCacheKey(normalizedPatch, cacheScope));
    const files = parsed.flatMap((item) => item.files);
    if (files.length > 0) return { kind: 'files', files };
    return { kind: 'raw', text: normalizedPatch, reason: 'Unsupported diff format. Showing raw patch.' };
  } catch {
    return { kind: 'raw', text: normalizedPatch, reason: 'Failed to parse patch. Showing raw patch.' };
  }
}

export function countFileDiffChanges(fileDiff: FileDiffMetadata): { additions: number; deletions: number } {
  let additions = 0;
  let deletions = 0;
  for (const hunk of fileDiff.hunks) {
    additions += hunk.additionCount;
    deletions += hunk.deletionCount;
  }
  return { additions, deletions };
}
