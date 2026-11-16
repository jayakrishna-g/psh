import type { UpdaterStatus } from '@shared/updater-types';

export type SidebarUpdateAction = 'none' | 'check' | 'retry' | 'restart';

export function sidebarUpdateAction(status: UpdaterStatus): SidebarUpdateAction {
  switch (status) {
    case 'idle':
    case 'not_available':
      return 'check';
    case 'error':
      return 'retry';
    case 'ready':
      return 'restart';
    case 'checking':
    case 'available':
    case 'downloading':
      return 'none';
  }
}

export function normalizeSidebarUpdatePercent(percent: number | null): number | null {
  if (percent == null || !Number.isFinite(percent)) return null;
  return Math.max(0, Math.min(100, Math.round(percent)));
}
