import { useMemo } from 'react';
import { useMrSpaceQuery } from './use-mr-space-query';
import { useActiveSpaceRuntimeUrl } from '@/providers/space-provider';
import { fetchMrDiscussions } from '../api';
import { parseReviewDiscussions } from '../lib/review-discussions';
import type { MergeRequestSummary } from '../types';

export function mrReviewDiscussionsQueryKey(
  runtimeUrl: string | null,
  mr: Pick<MergeRequestSummary, 'project_id' | 'iid'>,
) {
  return [
    'mr-hub',
    'discussions',
    runtimeUrl,
    mr.project_id,
    mr.iid,
  ] as const;
}

export function useMrReviewDiscussions(mr: MergeRequestSummary) {
  const runtimeUrl = useActiveSpaceRuntimeUrl();
  const query = useMrSpaceQuery({
    resource: ['discussions', mr.project_id, mr.iid],
    queryKey: mrReviewDiscussionsQueryKey(runtimeUrl, mr),
    queryFn: () =>
      runtimeUrl
        ? fetchMrDiscussions(runtimeUrl, mr.project_id, mr.iid)
        : Promise.reject(new Error('Runtime not ready')),
    enabled: !!runtimeUrl,
    staleTime: 30_000,
  });
  const threads = useMemo(
    () => parseReviewDiscussions(query.data?.items ?? []),
    [query.data?.items],
  );
  const inlineThreads = useMemo(
    () => threads.filter((thread) => Boolean(thread.position)),
    [threads],
  );
  const generalThreads = useMemo(
    () => threads.filter((thread) => !thread.position),
    [threads],
  );

  return { query, threads, inlineThreads, generalThreads };
}
