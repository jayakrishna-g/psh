import { useEffect, useLayoutEffect, useRef } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { useRouter } from '@tanstack/react-router';
import { useExperimentalFeature, useRuntimeUrl, useUser, useWorkspaceRuntimeUrls } from '@/providers/host-state-provider';
import { reconcileManagerWorkspacesAndRefresh, refreshOpenChatArchiveState, subscribeManagerTurnRefresh, synchronizeManagerFeatureSettings } from './api';
import { getElectronAPI } from '@/lib/rpc';
import { useQuery } from '@tanstack/react-query';
import { useChatStreamStore } from '@/features/chat/state/chat-stream-store';
import { clearArchivedChatUi, closeArchivedChatPanes, clearArchivedWorkspaceUi } from '@/features/chat/delete-chat-with-cleanup';
import { desktopStreamRegistry } from '@/lib/desktop-stream-manager';
import { useActiveChatStore } from '@/state/active-chat-store';
import { clearGitWorkspace } from '@/features/git/state/git-queries';
import { getRetainedChatTargets } from '@/chat-dock/dock-actions';

export function ManagerFeatureBridge() {
  const enabled = useExperimentalFeature('manager_thread');
  const runtimeUrl = useRuntimeUrl();
  const user = useUser();
  const userId = user?.id ?? user?.email ?? user?.open_id;
  const client = useQueryClient();
  const router = useRouter();
  const workspaceRuntimeUrls = useWorkspaceRuntimeUrls();
  const workspaceRuntimeUrlsRef = useRef(workspaceRuntimeUrls);
  const scopeRef = useRef({ runtimeUrl, userId });
  useLayoutEffect(() => {
    workspaceRuntimeUrlsRef.current = workspaceRuntimeUrls;
    scopeRef.current = { runtimeUrl, userId };
  }, [runtimeUrl, userId, workspaceRuntimeUrls]);
  useQuery({
    queryKey: ['manager-navigation', runtimeUrl, userId],
    queryFn: async () => {
      const isCurrent = () => scopeRef.current.runtimeUrl === runtimeUrl && scopeRef.current.userId === userId;
      return reconcileManagerWorkspacesAndRefresh(client, {
        list: () => getElectronAPI().listLocalWorkspaces(),
        reconcile: () => getElectronAPI().reconcileManagerWorkspaces(),
      }, isCurrent, async workspaceId => {
        const chats = Object.keys(useChatStreamStore.getState().chatsById)
          .filter(key => key.startsWith(`${workspaceId}\u001f`));
        clearArchivedWorkspaceUi(workspaceId);
        clearGitWorkspace(client, workspaceId);
        for (const key of chats) {
          desktopStreamRegistry.clearChat({ workspaceId, chatId: key.slice(workspaceId.length + 1), runtimeUrl: runtimeUrl! });
        }
        const base = `/workspace/${encodeURIComponent(workspaceId)}`;
        if (router.state.location.pathname !== base && !router.state.location.pathname.startsWith(`${base}/`)) return;
        const focused = useActiveChatStore.getState();
        if (focused.workspaceId && focused.workspaceId !== workspaceId && focused.chatId) {
          await router.navigate({ to: '/workspace/$workspaceId/chat/$chatId',
            params: { workspaceId: focused.workspaceId, chatId: focused.chatId }, replace: true });
        } else {
          await router.navigate({ to: '/workspace', replace: true });
        }
      });
    },
    // Replay once per scope (and on focus) even when disabled, so changes made
    // before the Coordinator was turned off still land. Only it needs polling.
    enabled: Boolean(runtimeUrl && userId), refetchInterval: enabled ? 5000 : false, retry: 1,
  });
  useEffect(() => {
    if (!enabled || !runtimeUrl || !userId) return;
    return subscribeManagerTurnRefresh(client, runtimeUrl, userId, useChatStreamStore, async isCurrent => {
      const targets = getRetainedChatTargets()
        .filter(target => workspaceRuntimeUrlsRef.current[target.workspaceId] === runtimeUrl);
      const generations = new Map(targets.map(target => [target.workspaceId,
        desktopStreamRegistry.getWorkspaceEndpointGeneration(target.workspaceId)]));
      await refreshOpenChatArchiveState(runtimeUrl, targets, target => {
        const keptWorkbench = closeArchivedChatPanes(target.workspaceId, target.chatId);
        clearArchivedChatUi(target.workspaceId, target.chatId);
        desktopStreamRegistry.clearChat({ ...target, runtimeUrl });
        if (!keptWorkbench && router.state.location.pathname === `/workspace/${encodeURIComponent(target.workspaceId)}/chat/${encodeURIComponent(target.chatId)}`) {
          void router.navigate({ to: '/workspace/$workspaceId/chat/new', params: { workspaceId: target.workspaceId }, replace: true });
        }
      }, target => isCurrent() && scopeRef.current.userId === userId && scopeRef.current.runtimeUrl === runtimeUrl
        && workspaceRuntimeUrlsRef.current[target.workspaceId] === runtimeUrl
        && desktopStreamRegistry.isTargetCurrent({ ...target, runtimeUrl }, generations.get(target.workspaceId)!));
    });
  }, [client, enabled, runtimeUrl, router, userId]);
  useEffect(() => {
    if (!runtimeUrl || !userId) return;
    let cancelled = false;
    const isCurrent = () => !cancelled && scopeRef.current.runtimeUrl === runtimeUrl && scopeRef.current.userId === userId;
    let retry: ReturnType<typeof setTimeout> | undefined;
    const sync = async () => {
      try {
        await synchronizeManagerFeatureSettings(client, runtimeUrl, userId, enabled, isCurrent);
      } catch (error) {
        if (isCurrent()) {
          console.warn('[manager-thread] Feature synchronization failed', error);
          retry = setTimeout(() => { void sync(); }, 5000);
        }
      }
    };
    void sync();
    return () => { cancelled = true; if (retry) clearTimeout(retry); };
  }, [client, enabled, runtimeUrl, userId]);
  return null;
}
