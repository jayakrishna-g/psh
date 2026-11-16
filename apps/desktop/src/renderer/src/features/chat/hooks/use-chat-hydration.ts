import { useCallback, useEffect, useReducer, useSyncExternalStore } from 'react';
import { desktopStreamRegistry, type DesktopChatTarget } from '@/lib/desktop-stream-manager';
import { fetchChatWindow, loadChatHydrationRecord } from '@/lib/chat-hydration';
import {
  chatStreamKey,
  hasHydratedChat,
  useChatStreamStore,
} from '@/features/chat/state/chat-stream-store';

export type ChatHydrationStatus =
  | { state: 'pending' }
  | { state: 'ready' }
  | { state: 'error'; error: Error; retry: () => void };

const inflight = new Map<string, Promise<void>>();

function hasCachedChat(target: DesktopChatTarget, endpointGeneration: number): boolean {
  if (!desktopStreamRegistry.isTargetCurrent(target, endpointGeneration)) return false;
  const { chatId, workspaceId } = target;
  if (hasHydratedChat(workspaceId, chatId)) return true;
  const streamState = desktopStreamRegistry.getState(target);
  if (streamState.chat?.chat_id === chatId) {
    useChatStreamStore.getState().hydrateFromStreamState(workspaceId, chatId, streamState);
    return true;
  }
  return false;
}

/**
 * Read a chat's newest turns into the stream store, once per session,
 * endpoint and chat however many panes or prefetches ask. Resolves once the
 * store holds them. With `refresh`, a chat already held is read again.
 */
function loadChat(
  target: DesktopChatTarget,
  endpointGeneration: number,
  sessionGeneration: number,
  refresh = false,
): Promise<void> {
  const { workspaceId, chatId, runtimeUrl } = target;
  const key = `${sessionGeneration}\u001f${chatStreamKey(workspaceId, chatId)}\u001f${endpointGeneration}\u001f${runtimeUrl}`;
  if (!refresh && hasCachedChat(target, endpointGeneration)) return Promise.resolve();
  const existing = inflight.get(key);
  if (existing) return existing;

  const isCurrent = () => sessionGeneration === desktopStreamRegistry.getSessionGeneration()
    && desktopStreamRegistry.isTargetCurrent(target, endpointGeneration);
  const task = (async () => {
    if (!isCurrent()) {
      throw new Error('Workspace endpoint changed during chat hydration.');
    }
    const unchanged = desktopStreamRegistry.captureTranscript(target);
    // The room join and durable record read are independent once the runtime
    // endpoint is known. Overlap them so remote latency is paid once rather
    // than serially on every cold chat open.
    const record = await loadChatHydrationRecord(
      () => desktopStreamRegistry.openChat(target),
      () => fetchChatWindow(runtimeUrl, workspaceId, chatId),
    );
    // A sign-out or endpoint switch meanwhile must not refill the caches.
    if (!isCurrent()) {
      throw new Error('Workspace endpoint changed during chat hydration.');
    }
    // The room is joined while the record is read, so live events can
    // outrun it: a turn's rows, an approval or question, task state. What
    // they brought is kept on top of the record.
    desktopStreamRegistry.hydrateFromRecord(target, record, { keepNewer: !unchanged() });
  })();

  inflight.set(key, task);
  void task.finally(() => {
    if (inflight.get(key) === task) inflight.delete(key);
  }).catch(() => undefined);
  return task;
}

/**
 * Load a chat before it is opened (one waiting on the reader, at idle time),
 * so opening it renders at once. Failures are left for the open to retry and
 * report.
 */
export function prefetchChat(target: DesktopChatTarget): Promise<void> {
  const endpointGeneration = desktopStreamRegistry.getWorkspaceEndpointGeneration(target.workspaceId);
  if (!desktopStreamRegistry.isTargetCurrent(target, endpointGeneration)) return Promise.resolve();
  return loadChat(target, endpointGeneration, desktopStreamRegistry.getSessionGeneration())
    .then(() => {
      useChatStreamStore.getState().markHydrationReady(target.workspaceId, target.chatId);
    })
    .catch(() => undefined);
}

/**
 * Read a chat already held again (reopened, or the window regained focus):
 * its newest turns, joined to the earlier ones paged in and to what live
 * events brought meanwhile.
 */
export function refreshChat(
  target: DesktopChatTarget,
  endpointGeneration = desktopStreamRegistry.getWorkspaceEndpointGeneration(target.workspaceId),
  sessionGeneration = desktopStreamRegistry.getSessionGeneration(),
): Promise<void> {
  return loadChat(target, endpointGeneration, sessionGeneration, true);
}

/**
 * Imperative, Zustand-backed hydration for a chat pane. React Query remains
 * support infrastructure for lists/variants; this hook owns the hot chat
 * record load path and never blanks cached messages while a fetch is pending.
 */
export function useEnsureChatHydrated(
  workspaceId: string,
  chatId: string,
  runtimeUrl: string | null,
): ChatHydrationStatus {
  const key = chatStreamKey(workspaceId, chatId);
  const hydration = useChatStreamStore((state) => state.hydrationByChatId[key]);
  const sessionGeneration = desktopStreamRegistry.getSessionGeneration();
  const [attempt, retryAttempt] = useReducer((value: number) => value + 1, 0);
  const endpointGeneration = useSyncExternalStore(
    desktopStreamRegistry.subscribeEndpointChanges,
    () => desktopStreamRegistry.getWorkspaceEndpointGeneration(workspaceId),
  );
  const retry = useCallback(() => {
    if (sessionGeneration !== desktopStreamRegistry.getSessionGeneration()) return;
    if (!runtimeUrl || !desktopStreamRegistry.isTargetCurrent({ workspaceId, chatId, runtimeUrl }, endpointGeneration)) return;
    const store = useChatStreamStore.getState();
    // Claim the retry synchronously so rapid clicks or another pane showing the
    // same chat cannot start duplicate reads. Never reconnect/activate a Space.
    if (store.hydrationByChatId[key]?.state !== 'error') return;
    store.markHydrationPending(workspaceId, chatId);
    retryAttempt();
  }, [workspaceId, chatId, runtimeUrl, endpointGeneration, sessionGeneration, key]);

  useEffect(() => {
    let cancelled = false;
    if (!runtimeUrl) return () => { cancelled = true; };
    const target = { workspaceId, chatId, runtimeUrl };
    const isCurrent = () => !cancelled
      && sessionGeneration === desktopStreamRegistry.getSessionGeneration()
      && desktopStreamRegistry.isTargetCurrent(target, endpointGeneration);
    if (!isCurrent()) {
      return () => { cancelled = true; };
    }
    const refreshCachedChat = () => {
      if (!isCurrent()) return;
      void refreshChat(target, endpointGeneration, sessionGeneration).catch((err: unknown) => {
        if (import.meta.env.DEV) {
          console.debug('[chat-hydration] background refresh failed', { chatId, err });
        }
      });
    };
    window.addEventListener('focus', refreshCachedChat);

    if (hasCachedChat(target, endpointGeneration)) {
      useChatStreamStore.getState().markHydrationReady(workspaceId, chatId);
      refreshCachedChat();
      return () => {
        cancelled = true;
        window.removeEventListener('focus', refreshCachedChat);
      };
    }

    const startedAt = performance.now();
    useChatStreamStore.getState().markHydrationPending(workspaceId, chatId);
    loadChat(target, endpointGeneration, sessionGeneration)
      .then(() => {
        if (!isCurrent()) return;
        const durationMs = Math.round(performance.now() - startedAt);
        useChatStreamStore.getState().markHydrationReady(workspaceId, chatId, durationMs);
        if (import.meta.env.DEV) {
          console.debug('[chat-hydration] ready', { chatId, durationMs });
        }
      })
      .catch((err: unknown) => {
        if (!isCurrent()) return;
        const error = err instanceof Error ? err : new Error(String(err));
        useChatStreamStore.getState().markHydrationError(workspaceId, chatId, error);
      });

    return () => {
      cancelled = true;
      window.removeEventListener('focus', refreshCachedChat);
    };
  }, [workspaceId, chatId, runtimeUrl, endpointGeneration, sessionGeneration, attempt]);

  if (hydration?.state === 'ready') return { state: 'ready' };
  if (hydration?.state === 'error') return { state: 'error', error: new Error(hydration.error), retry };
  return { state: 'pending' };
}

export const useChatHydration = useEnsureChatHydrated;

