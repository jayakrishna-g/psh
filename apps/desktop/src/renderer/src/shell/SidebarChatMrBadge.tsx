import { useMemo } from 'react';
import { useTranslation } from 'react-i18next';
import {
  sortMergeRequests,
  useWorkspaceMrLookup,
  useWorkspaceMrOwner,
  type WorkspaceMrTarget,
} from '@/features/mr-hub/hooks/use-workspace-mr-lookup';
import { mrState, type MrState } from './mr-state';
import { MrBadge } from './SidebarMrBadge';

function useBadgeLabel() {
  const { t } = useTranslation('sidebar');
  return (iid: number, state: MrState) =>
    state === 'linked'
      ? t('mr_badge', { iid })
      : t('mr_badge_state', { iid, state: t(`mr_state_${state}`) });
}

/**
 * The MR for a chat row. A chat started from MR Hub shows the MR it was
 * started on; any other shows the open MR from its project's branch, through
 * the lookup the composer's git island reads, passively: one cached answer per
 * project that the rows never poll.
 */
export function SidebarChatMrBadge({
  workspaceId,
  chatIid,
}: {
  workspaceId: string;
  /** The MR an MR Hub chat was started on. */
  chatIid: number | null;
}) {
  const label = useBadgeLabel();
  const owner = useWorkspaceMrOwner(workspaceId);
  if (!owner) {
    return chatIid !== null ? <MrBadge iid={chatIid} state="linked" label={label(chatIid, 'linked')} /> : null;
  }
  return (
    <OwnedMrBadge
      key={owner.key}
      workspaceId={workspaceId}
      target={owner.target}
      revision={owner.revision}
      chatIid={chatIid}
      label={label}
    />
  );
}

function OwnedMrBadge({
  workspaceId,
  target,
  revision,
  chatIid,
  label,
}: {
  workspaceId: string;
  target: WorkspaceMrTarget;
  revision: number;
  chatIid: number | null;
  label: (iid: number, state: MrState) => string;
}) {
  const { lookup } = useWorkspaceMrLookup(workspaceId, target, revision, { passive: true });
  const mergeRequests = useMemo(
    () => sortMergeRequests(lookup.presentationData?.mergeRequests),
    [lookup.presentationData?.mergeRequests],
  );
  // The chat's own MR wins; the branch's open MRs only say what state it is in.
  const shown = chatIid !== null
    ? mergeRequests.find((mergeRequest) => mergeRequest.iid === chatIid)
    : mergeRequests[0];
  if (chatIid !== null && !shown) {
    return <MrBadge iid={chatIid} state="linked" label={label(chatIid, 'linked')} />;
  }
  if (!shown) return null;
  const state = mrState(shown.state, shown.draft);
  return <MrBadge iid={shown.iid} state={state} title={shown.title} label={label(shown.iid, state)} />;
}
