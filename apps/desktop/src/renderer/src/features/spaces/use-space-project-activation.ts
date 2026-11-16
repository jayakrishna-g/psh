import { useEffect } from 'react';
import { useActiveSpace } from '@/providers/space-provider';
import { getElectronAPI, type WorkspaceSessionResult } from '@/lib/rpc';
import { useSpaceNavigation } from './SpaceNavigationProvider';
import { useSpaceActionOwner } from './use-space-action-owner';

/** Only the current route may focus a project; a retained pane never does. */
export function useSpaceProjectActivation(workspaceId: string | null, {
  enabled, onActivated, onError,
}: {
  enabled: boolean;
  onActivated: (session: WorkspaceSessionResult | null) => void;
  onError: () => void;
}) {
  const { activeSpace, activatingSpaceId, isReady } = useActiveSpace();
  const { isNavigating } = useSpaceNavigation();
  const canFocus = enabled && !isNavigating && !activatingSpaceId
    && (workspaceId === null || activeSpace.workspaceIds.includes(workspaceId));
  const { tryCapture } = useSpaceActionOwner(['project-focus', workspaceId], canFocus);
  useEffect(() => {
    // Space activation clears outgoing focus before connecting. Do not race
    // that reset or re-activate the outgoing route during optimistic selection.
    if (!isReady || !enabled || isNavigating || activatingSpaceId) return;
    // Cached routes remain navigable offline, but never initiate a connection.
    // A replacement endpoint/generation re-runs focus once the Space is live.
    const lease = workspaceId ? tryCapture() : null;
    if (workspaceId && !lease) return;
    let cancelled = false;
    const isCurrent = () => !cancelled && (!lease || lease.isCurrent());
    void getElectronAPI().activateWorkspace(workspaceId)
      .then(session => { if (isCurrent()) onActivated(session); })
      .catch(() => { if (isCurrent()) onError(); });
    return () => { cancelled = true; };
  }, [activatingSpaceId, enabled, isNavigating, isReady, onActivated, onError, tryCapture, workspaceId]);
}
