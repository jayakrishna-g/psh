import type { WorkspaceAppearance } from '@shared/workspace-appearance';
import { getElectronAPI } from '@/lib/rpc';

/** True when something other than the default look was picked. */
export function hasCustomAppearance(appearance: WorkspaceAppearance): boolean {
  return Boolean(appearance.icon || appearance.color);
}

/**
 * Give a just-created project the look picked while adding it. Creation has
 * already succeeded, so a failure here only logs: the project stays, with
 * the default look, which Project settings can still change.
 */
export async function applyNewWorkspaceAppearance(
  kind: 'local' | 'remote',
  workspaceId: string,
  appearance: WorkspaceAppearance,
): Promise<void> {
  if (!hasCustomAppearance(appearance)) return;
  try {
    if (kind === 'remote') await getElectronAPI().updateRemoteWorkspace(workspaceId, { appearance });
    else await getElectronAPI().updateLocalWorkspace(workspaceId, { appearance });
  } catch (error) {
    console.warn('[workspace] could not apply the chosen look to the new project', error);
  }
}
