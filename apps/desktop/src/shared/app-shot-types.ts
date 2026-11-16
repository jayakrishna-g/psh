export type AppShotSource = {
  id: string;
  title: string;
  previewDataUrl: string | null;
  appIconDataUrl: string | null;
};

export type AppShotCapture = {
  bytes: Uint8Array;
  fileName: string;
  width: number;
  height: number;
};

export type AppShotResult =
  | { status: 'sources'; sources: AppShotSource[] }
  | { status: 'captured'; capture: AppShotCapture }
  | { status: 'permission-required' }
  | { status: 'cancelled' }
  | { status: 'failed'; code: 'capture-failed' | 'source-unavailable' };

export type AppShotCaptureRequest = {
  sourceId: string;
};

export type AppShotPermissionActionResult =
  | { status: 'opened' }
  | { status: 'unsupported' }
  | { status: 'failed' };
