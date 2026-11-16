import { useEffect, useMemo, useRef, useState } from 'react';
import { useShallow } from 'zustand/react/shallow';
import { useRendererPreferencesStore } from '@/state/preferences-store';
import { useChatStreamStore } from '@/features/chat/state/chat-stream-store';
import { notificationBus } from '@/features/notifications/notification-bus';
import { getElectronAPI } from '@/lib/rpc';
import { useUnreadChatsStore } from '@/state/unread-chats-store';
import { projectPetBackgroundChatKeys, projectPetNotifications, projectPetWorkingChatKeys } from './pet-notifications';
import { useHostWorkspaces } from '@/providers/host-state-provider';
import { useRemoteHosts } from '@/features/workspace/hooks/use-remote-hosts';

/** Reuse the main renderer's live task state; the pet never opens another stream. */
export function DesktopPetActivityBridge({ workspaceId }: { workspaceId: string | null }) {
  const enabled = useRendererPreferencesStore((state) => state.desktopPet.enabled);
  const [completedTurn, setCompletedTurn] = useState(0);
  const activities = useUnreadChatsStore((state) => state.activities);
  const localWorkspaces = useHostWorkspaces();
  const { data: remoteHosts = [] } = useRemoteHosts(true);
  const workspaces = useMemo(() => [...localWorkspaces, ...remoteHosts.flatMap((host) => host.workspaces)], [localWorkspaces, remoteHosts]);
  const source = useChatStreamStore(useShallow((state) => ({
    chatsById: state.chatsById,
    pendingDeferredByChatId: state.pendingDeferredByChatId,
    planReviewStateByChatId: state.planReviewStateByChatId,
    activeStreamingChatIds: state.activeStreamingChatIds,
  })));
  // Counted as the Runtime counts it, so the Pet's tasks do not change when
  // this window opens or closes.
  const backgroundChatKeys = useChatStreamStore(useShallow((state) => projectPetBackgroundChatKeys(state.backgroundTasksByChatId)));
  const notifications = useMemo(() => projectPetNotifications(activities, source, workspaces), [activities, source, workspaces]);
  const workingChatKeys = useMemo(() => enabled
    ? projectPetWorkingChatKeys([...source.activeStreamingChatIds, ...backgroundChatKeys], notifications.waiting) : [],
  [enabled, source.activeStreamingChatIds, backgroundChatKeys, notifications.waiting]);
  const observedChatKeys = useMemo(() => [...new Set([
    ...source.activeStreamingChatIds, ...Object.keys(source.pendingDeferredByChatId),
    ...Object.keys(source.planReviewStateByChatId), ...Object.keys(source.chatsById),
  ])].slice(0, 500), [source]);

  useEffect(() => {
    if (!enabled || !workspaceId) return;
    const subscription = notificationBus.events$.subscribe((event) => {
      if (event.type === 'turn.completed' && event.workspaceId === workspaceId) {
        setCompletedTurn((value) => value + 1);
      }
    });
    return () => subscription.unsubscribe();
  }, [enabled, workspaceId]);

  // Every agent step replaces the chat records, so these projections are
  // rebuilt that often while their content rarely moves. Only send main what
  // changed: each send is an IPC that main merges and forwards to the Pet.
  const lastPublished = useRef<string | null>(null);
  useEffect(() => {
    const activity = { working: workingChatKeys.length > 0, workingChatKeys, observedChatKeys, completedTurn, notifications };
    const serialized = JSON.stringify(activity);
    if (serialized === lastPublished.current) return;
    lastPublished.current = serialized;
    getElectronAPI().publishDesktopPetActivity(activity);
  }, [workingChatKeys, observedChatKeys, completedTurn, notifications]);

  useEffect(() => () => {
    getElectronAPI().publishDesktopPetActivity({ working: false, workingChatKeys: [], completedTurn: 0, notifications: { unread: [], waiting: [] } });
  }, []);
  return null;
}
