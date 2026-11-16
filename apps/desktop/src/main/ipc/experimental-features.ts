import { ipcMain } from 'electron';
import { IPC } from '../../shared/channels.js';
import {
  isExperimentalFeatureId,
  type ExperimentalFeatureId,
} from '../../shared/experimental-features.js';
import type { Orchestrator } from '../workspaces/orchestrator.js';

function parseExperimentalFeatureUpdate(request: unknown): {
  id: ExperimentalFeatureId;
  enabled: boolean;
} {
  if (!request || typeof request !== 'object') {
    throw new Error('Invalid experimental feature update.');
  }
  const { id, enabled } = request as { id?: unknown; enabled?: unknown };
  if (!isExperimentalFeatureId(id) || typeof enabled !== 'boolean') {
    throw new Error('Invalid experimental feature update.');
  }
  return { id, enabled };
}

export function registerExperimentalFeaturesIpc(orchestrator: Orchestrator): void {
  ipcMain.handle(IPC.getExperimentalFeatures, () => orchestrator.getExperimentalFeatures());
  ipcMain.handle(IPC.setExperimentalFeature, (_event, request: unknown) => {
    const { id, enabled } = parseExperimentalFeatureUpdate(request);
    return orchestrator.setExperimentalFeature(id, enabled);
  });
}
