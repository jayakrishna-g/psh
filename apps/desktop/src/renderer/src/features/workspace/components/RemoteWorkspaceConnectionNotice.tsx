import { useActiveSpace } from '@/providers/space-provider';
import { SpaceConnectionNotice } from '@/features/spaces/components/SpaceConnectionNotice';

/** Existing panes keep their owning machine even while another Space is active. */
export function RemoteWorkspaceConnectionNotice({ workspaceId, paneId }: {
  workspaceId: string;
  context: 'new-chat' | 'existing-chat';
  paneId?: string | null;
}) {
  const { spaces } = useActiveSpace();
  const space = spaces.find(candidate => candidate.workspaceIds.includes(workspaceId));
  // Inside the composer's banner stack (see composer-banner.tsx).
  return space ? <SpaceConnectionNotice space={space} paneId={paneId} presentation="banner" /> : null;
}
