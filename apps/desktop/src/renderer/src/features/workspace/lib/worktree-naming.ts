import type { QueryClient } from '@tanstack/react-query';
import { queryKeys } from '@/lib/query-keys';

type NamedWorkspace = { id: string; label: string };

/**
 * Every known project's name by id — local and SSH — read from the
 * workspace lists the app already keeps cached. Worktree naming uses it to
 * find a source's main project and to avoid names already taken.
 */
export function knownWorkspaceLabels(queryClient: QueryClient): Map<string, string> {
  const local = queryClient.getQueryData<NamedWorkspace[]>(queryKeys.workspaces()) ?? [];
  const remote = queryClient.getQueryData<NamedWorkspace[]>(queryKeys.remoteWorkspaces()) ?? [];
  return new Map([...local, ...remote].map((workspace) => [workspace.id, workspace.label]));
}
