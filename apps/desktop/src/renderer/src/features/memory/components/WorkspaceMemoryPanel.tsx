import { useCallback } from 'react';
import { useTranslation } from 'react-i18next';
import { MemoryBrowser } from '@/features/memory/components/MemoryBrowser';
import { desktopStreamRegistry } from '@/lib/desktop-stream-manager';
import { getElectronAPI } from '@/lib/rpc';
import { useRuntimeUrlForWorkspace } from '@/providers/host-state-provider';

type WorkspaceMemoryPanelProps = {
  workspaceId: string;
  contentTarget?: HTMLDivElement | null;
  navigationVisible?: boolean;
  contentVisible?: boolean;
  onNavigate?: () => void;
};

export function WorkspaceMemoryPanel({
  workspaceId,
  contentTarget,
  navigationVisible,
  contentVisible,
  onNavigate,
}: WorkspaceMemoryPanelProps) {
  const { t } = useTranslation('chat');
  const runtimeUrl = useRuntimeUrlForWorkspace(workspaceId);
  const resolveRuntimeUrl = useCallback(async () => {
    const session = await getElectronAPI().getWorkspaceSession(workspaceId);
    desktopStreamRegistry.updateWorkspaceSession(session);
    const resolved = session.runtimeUrl;
    if (!resolved) throw new Error(t('runtime_not_available_workspace'));
    return resolved;
  }, [t, workspaceId]);

  return (
    <MemoryBrowser
      contentTarget={contentTarget}
      navigationVisible={navigationVisible}
      contentVisible={contentVisible}
      onNavigate={onNavigate}
      runtimeUrl={runtimeUrl}
      resolveRuntimeUrl={resolveRuntimeUrl}
      scope="workspace"
      workspaceId={workspaceId}
      title={t('project_memory')}
      description={t('project_memory_desc')}
    />
  );
}
