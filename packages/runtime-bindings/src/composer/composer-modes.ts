export const DEFAULT_RUNTIME_MODE_ID = 'edit';
export const DEFAULT_RUNTIME_MODE_LABEL = 'Ask Permission';
export const LEGACY_AUTO_RUNTIME_MODE_ID = 'auto';

export const RUNTIME_MODE_LABELS = {
  edit: DEFAULT_RUNTIME_MODE_LABEL,
  plan: 'Plan',
  'dangerous-edit': 'Bypass Permission',
} as const;

export type BuiltInRuntimeModeId = keyof typeof RUNTIME_MODE_LABELS;

export function isBuiltInRuntimeModeId(value: string): value is BuiltInRuntimeModeId {
  return Object.prototype.hasOwnProperty.call(RUNTIME_MODE_LABELS, value);
}

export function normalizeRuntimeModeId(
  value: string | null | undefined,
  fallback: string = DEFAULT_RUNTIME_MODE_ID,
): string {
  const trimmed = typeof value === 'string' ? value.trim() : '';
  if (!trimmed || trimmed === LEGACY_AUTO_RUNTIME_MODE_ID) {
    return fallback;
  }
  return trimmed;
}

export function labelForRuntimeMode(
  value: string | null | undefined,
  fallbackLabel?: string | null,
): string {
  const modeId = normalizeRuntimeModeId(value);
  return RUNTIME_MODE_LABELS[modeId as BuiltInRuntimeModeId] ?? fallbackLabel?.trim() ?? modeId;
}

export function builtInRuntimeModeOptions(): Array<{ id: BuiltInRuntimeModeId; label: string }> {
  return Object.entries(RUNTIME_MODE_LABELS).map(([id, label]) => ({
    id: id as BuiltInRuntimeModeId,
    label,
  }));
}
