import { useMemo } from 'react';
import { useNavigate } from '@tanstack/react-router';
import { fetchMrPipelineStatus } from '@/features/mr-hub/api';
import { useMrSpaceQuery } from '@/features/mr-hub/hooks/use-mr-space-query';
import {
  sortMergeRequests,
  useWorkspaceMrLookup,
  useWorkspaceMrOwner,
  type WorkspaceMrTarget,
} from '@/features/mr-hub/hooks/use-workspace-mr-lookup';
import { mrPipelineQueryIdentity } from '@/features/mr-hub/lib/pipeline-context';
import type { MergeRequestSummary } from '@/features/mr-hub/types';
import { ComposerGitBar, type ComposerGitBarProps } from './composer-git-bar';

/**
 * The git island above the composer, plus the open MR for its branch when the
 * workspace's Space has GitLab connected. The lookup is the one behind the
 * header's "Go to MR", so both read a single cached answer.
 */
export function ComposerGitIsland(props: Omit<ComposerGitBarProps, 'mergeRequest'>) {
  const owner = useWorkspaceMrOwner(props.workspaceId);
  if (!owner || props.enabled === false) return <ComposerGitBar {...props} />;
  return <OwnedComposerGitIsland key={owner.key} {...props} target={owner.target} revision={owner.revision} />;
}

function OwnedComposerGitIsland({
  target,
  revision,
  ...props
}: Omit<ComposerGitBarProps, 'mergeRequest'> & { target: WorkspaceMrTarget; revision: number }) {
  const navigate = useNavigate();
  const { viewIsCurrent, lookup } = useWorkspaceMrLookup(props.workspaceId, target, revision);
  const mergeRequests = useMemo(
    () => sortMergeRequests(lookup.presentationData?.mergeRequests),
    [lookup.presentationData?.mergeRequests],
  );
  const latest = mergeRequests[0];
  if (!latest) return <ComposerGitBar {...props} />;
  const open = () => {
    if (viewIsCurrent()) void navigate({ to: '/mr-hub', search: { project: latest.project_id, iid: latest.iid } });
  };
  return (
    <ComposerGitBarWithPipeline
      {...props}
      mr={latest}
      others={mergeRequests.length - 1}
      runtimeUrl={target.runtimeUrl}
      onOpen={open}
    />
  );
}

/** Reads the MR's pipeline through MR Hub's cache, so the dot matches its Build tab. */
function ComposerGitBarWithPipeline({
  mr,
  others,
  runtimeUrl,
  onOpen,
  ...props
}: Omit<ComposerGitBarProps, 'mergeRequest'> & {
  mr: MergeRequestSummary;
  others: number;
  runtimeUrl: string | null;
  onOpen: () => void;
}) {
  const pipeline = useMrSpaceQuery({
    ...mrPipelineQueryIdentity(mr.project_id, mr.iid, runtimeUrl),
    queryFn: () => runtimeUrl
      ? fetchMrPipelineStatus(runtimeUrl, mr.project_id, mr.iid)
      : Promise.reject(new Error('Runtime not ready')),
    enabled: Boolean(runtimeUrl),
    staleTime: 30_000,
    refetchInterval: 60_000,
  });
  return (
    <ComposerGitBar
      {...props}
      mergeRequest={{
        iid: mr.iid,
        title: mr.title,
        others,
        pipelineStatus: pipeline.data?.latest?.status ?? null,
        state: mr.state,
        draft: mr.draft,
        onOpen,
      }}
    />
  );
}
