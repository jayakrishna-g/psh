import { IPC } from '../../shared/channels.js';
import {
  UPDATER_STATUSES,
  type UpdaterSimulationState,
  type UpdaterStatus,
} from '../../shared/updater-types.js';

const DEFAULT_SIMULATED_VERSION = '26.999.0-dev';

export type UpdaterSimulationEvent = {
  channel: string;
  payload: Record<string, unknown>;
};

export function resolveUpdaterSimulationEvent(request: unknown): UpdaterSimulationEvent {
  if (!request || typeof request !== 'object' || Array.isArray(request)) {
    throw new Error('Updater simulator request must be an object');
  }

  const input = request as Partial<UpdaterSimulationState>;
  if (!isUpdaterStatus(input.status)) {
    throw new Error(`Invalid updater simulator status: ${String(input.status)}`);
  }

  const version = nonEmptyString(input.version) ?? DEFAULT_SIMULATED_VERSION;
  const userInitiated = input.userInitiated ?? true;

  switch (input.status) {
    case 'idle':
      return { channel: IPC.updaterReset, payload: {} };
    case 'checking':
      return { channel: IPC.updaterChecking, payload: { userInitiated } };
    case 'available':
      return {
        channel: IPC.updaterAvailable,
        payload: { version, staged: false, userInitiated },
      };
    case 'downloading':
      return {
        channel: IPC.updaterInstalling,
        payload: { version, percent: normalizePercent(input.percent), userInitiated },
      };
    case 'ready':
      return {
        channel: IPC.updaterInstalling,
        payload: { version, percent: 100, userInitiated },
      };
    case 'not_available':
      return {
        channel: IPC.updaterNotAvailable,
        payload: { version, userInitiated },
      };
    case 'error':
      return {
        channel: IPC.updaterError,
        payload: {
          message: nonEmptyString(input.error) ?? 'Simulated update failure',
          userInitiated,
        },
      };
  }
}

function isUpdaterStatus(value: unknown): value is UpdaterStatus {
  return typeof value === 'string' && UPDATER_STATUSES.includes(value as UpdaterStatus);
}

function nonEmptyString(value: unknown): string | null {
  return typeof value === 'string' && value.trim() ? value.trim() : null;
}

function normalizePercent(value: unknown): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return 0;
  return Math.max(0, Math.min(100, Math.round(value)));
}
