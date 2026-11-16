import type { PetPrompt } from './desktop-pet-types.js';

export const DEFAULT_GHOST_MODE_SHORTCUT = 'CommandOrControl+Shift+Space';

export type GhostModeWindowBounds = {
  x: number;
  y: number;
  width: number;
  height: number;
};

export type GhostModeDisplayWorkArea = GhostModeWindowBounds;

export function restoreGhostModeWindowBounds(
  value: unknown,
  workAreas: readonly GhostModeDisplayWorkArea[],
): GhostModeWindowBounds | null {
  if (!value || typeof value !== 'object') return null;
  const candidate = value as Partial<Record<keyof GhostModeWindowBounds, unknown>>;
  if (
    typeof candidate.x !== 'number' || !Number.isFinite(candidate.x)
    || typeof candidate.y !== 'number' || !Number.isFinite(candidate.y)
    || typeof candidate.width !== 'number' || !Number.isFinite(candidate.width)
    || typeof candidate.height !== 'number' || !Number.isFinite(candidate.height)
  ) return null;

  const bounds: GhostModeWindowBounds = {
    x: Math.round(candidate.x),
    y: Math.round(candidate.y),
    width: Math.round(candidate.width),
    height: Math.round(candidate.height),
  };
  if (bounds.width < 640 || bounds.width > 2400) return null;
  if (bounds.height < 400 || bounds.height > 1600) return null;

  const visible = workAreas.some((area) => {
    const intersectionWidth = Math.max(
      0,
      Math.min(bounds.x + bounds.width, area.x + area.width) - Math.max(bounds.x, area.x),
    );
    const intersectionHeight = Math.max(
      0,
      Math.min(bounds.y + bounds.height, area.y + area.height) - Math.max(bounds.y, area.y),
    );
    return intersectionWidth >= 64 && intersectionHeight >= 40;
  });
  return visible ? bounds : null;
}

export type GhostModeShortcutSettings = {
  accelerator: string;
  registered: boolean;
  error: string | null;
};

export type GhostModeInvocation = {
  invocationId: string;
  userId: string;
  workspaceId: string;
  chatId: string;
  runtimeUrl: string;
  createdAt: string;
  initialSubmission?: { id: string; text: string; attachments?: PetPrompt['attachments'] };
};

export type GhostModeView = 'chat' | 'catch-up';
export type GhostModeSnapshot = (
  | { status: 'idle' }
  | { status: 'loading' }
  | { status: 'ready'; invocation: GhostModeInvocation }
  | { status: 'error'; message: string }
) & { view?: GhostModeView };

export type GhostModeResizeRequest = {
  width: number;
  height: number;
};
