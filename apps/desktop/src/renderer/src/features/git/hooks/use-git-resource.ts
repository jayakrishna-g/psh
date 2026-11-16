import { useContext } from 'react';
import { useConversationVisible } from '@/chat-dock/conversation-visibility';
import { useQuery } from '@tanstack/react-query';
import { useRuntimeUrlForWorkspace } from '@/providers/host-state-provider';
import { InternalWorkspaceRuntimeContext } from '@/lib/internal-workspace-runtime-context';
import { gitResourceQueryOptions, type GitResourceName } from '../state/git-queries';

export function useGitResource<K extends GitResourceName>(workspaceId: string | null, resource: K, enabled = true, poll: boolean | number = false) {
  const conversationVisible = useConversationVisible();
  const runtimeUrl = useRuntimeUrlForWorkspace(workspaceId);
  const internal = useContext(InternalWorkspaceRuntimeContext);
  // Internal chat APIs have a Runtime binding before chat metadata arrives,
  // but their hidden workspace is never a Desktop Git project.
  return useQuery(gitResourceQueryOptions(workspaceId, runtimeUrl, resource, {
    enabled: enabled && internal?.workspaceId !== workspaceId, poll, visible: conversationVisible,
  }));
}
