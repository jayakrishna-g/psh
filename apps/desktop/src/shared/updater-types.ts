export const UPDATER_STATUSES = [
  'idle',
  'checking',
  'available',
  'downloading',
  'ready',
  'error',
  'not_available',
] as const;

export type UpdaterStatus = (typeof UPDATER_STATUSES)[number];

export type UpdaterSimulationState = {
  status: UpdaterStatus;
  version?: string;
  percent?: number;
  userInitiated?: boolean;
  error?: string;
};
