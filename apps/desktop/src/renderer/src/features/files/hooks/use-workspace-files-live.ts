import { useEffect } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { desktopStreamManager } from '@/lib/desktop-stream-manager';
import { getElectronAPI } from '@/lib/rpc';
import { subscribeWorkspaceFileChanges } from '../lib/workspace-files-live';

export function useWorkspaceFilesLive(
  workspaceId: string | null | undefined, runtimeUrl: string | null, visible: boolean,
) {
  const client = useQueryClient();
  useEffect(() => {
    if (!workspaceId || !runtimeUrl || !visible) return;
    return subscribeWorkspaceFileChanges(
      client, workspaceId, runtimeUrl,
      (listener) => desktopStreamManager.watchWorkspaceFiles(workspaceId, runtimeUrl, listener),
      () => getElectronAPI().fsInvalidateWorkspaceIndex(workspaceId),
    );
  }, [client, workspaceId, runtimeUrl, visible]);
}
