import {
  memo,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type PointerEvent as ReactPointerEvent,
} from 'react';
import {
  ArrowUpRight,
  History,
  LoaderCircle,
  PanelLeftClose,
  X,
} from 'lucide-react';
import type { GhostModeSnapshot } from '@shared/ghost-mode-types';

import { ChatShell } from '@/features/chat/components/chat-shell/chat-shell';
import { useWorkspaceChats } from '@/features/workspace/hooks/use-workspace-chats';
import { desktopStreamRegistry } from '@/lib/desktop-stream-manager';
import { getElectronAPI } from '@/lib/rpc';
import { useRuntimeUrl, useUser } from '@/providers/host-state-provider';
import { Button } from '@/ui/button';
import { MENU_SURFACE_CLASS } from '@/ui/menu-surface';
import { cn } from '@/lib/utils';
import { hasShownOverlay } from './pet-overlays';
import { usePetChatVisibility } from './use-pet-chat-visibility';

export const PetChatPanel = memo(function PetChatPanel({ active = true }: { active?: boolean }) {
  const user = useUser();
  const runtimeUrl = useRuntimeUrl();
  const [snapshot, setSnapshot] = useState<GhostModeSnapshot>({ status: 'idle' });
  const [selectedChatId, setSelectedChatId] = useState<string | null>(null);
  const [attachedInvocationId, setAttachedInvocationId] = useState<string | null>(null);
  const [isHistoryOpen, setIsHistoryOpen] = useState(false);
  const resizeOrigin = useRef<{
    pointerId: number;
    x: number;
    y: number;
    width: number;
    height: number;
  } | null>(null);
  const resizeFrame = useRef<number | null>(null);
  // Never render a transcript whose owner differs from the live session.
  const invocation = snapshot.status === 'ready'
    && user?.id === snapshot.invocation.userId
    ? snapshot.invocation : null;
  usePetChatVisibility(invocation?.workspaceId ?? null, selectedChatId, active);

  useEffect(() => {
    let current = true;
    let receivedEvent = false;
    const dispose = getElectronAPI().onGhostModeSnapshot((next) => { receivedEvent = true; setSnapshot(next); });
    void getElectronAPI().getGhostModeSnapshot().then((initial) => {
      if (current && !receivedEvent) setSnapshot(initial);
    });
    return () => { current = false; dispose(); };
  }, []);

  useEffect(() => {
    if (!invocation) {
      setSelectedChatId(null);
      setAttachedInvocationId(null);
      setIsHistoryOpen(false);
      desktopStreamRegistry.disconnectAll();
      return;
    }
    setSelectedChatId(invocation.chatId);
    setIsHistoryOpen(false);
  }, [invocation?.invocationId]);

  useEffect(() => {
    if (invocation && runtimeUrl) desktopStreamRegistry.setLocalRuntimeUrl(runtimeUrl);
    else desktopStreamRegistry.disconnectAll();
  }, [Boolean(invocation), runtimeUrl]);

  useEffect(() => {
    if (!active) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.defaultPrevented || hasShownOverlay(document)) return;
      event.preventDefault();
      void getElectronAPI().hideGhostMode();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [active]);

  useEffect(() => () => {
    if (resizeFrame.current !== null) window.cancelAnimationFrame(resizeFrame.current);
  }, []);

  const chats = useWorkspaceChats(
    invocation ? runtimeUrl : null,
    invocation?.workspaceId ?? null,
    invocation?.workspaceId ?? 'ghost-mode',
    Boolean(invocation && runtimeUrl),
  );
  useEffect(() => {
    if (invocation) void chats.refetch();
  }, [invocation?.invocationId]);

  const history = useMemo(() => [
    ...(chats.data?.pinnedChats ?? []),
    ...(chats.data?.recentChats ?? []),
  ], [chats.data]);
  const initialFiles = useMemo(() => {
    if (
      !invocation
      || selectedChatId !== invocation.chatId
      || attachedInvocationId === invocation.invocationId
    ) return [];
    return (invocation.initialSubmission?.attachments ?? []).map((file) => new File(
      [new Uint8Array(file.bytes).buffer], file.name, { type: file.type },
    ));
  }, [attachedInvocationId, invocation?.invocationId, selectedChatId]);

  const retryInvocation = useCallback(() => {
    void getElectronAPI().invokeGhostMode();
  }, []);

  const continueInDesktop = useCallback(() => {
    void getElectronAPI().continueGhostChatInDesktop();
  }, []);

  const requestResize = useCallback((width: number, height: number) => {
    if (resizeFrame.current !== null) window.cancelAnimationFrame(resizeFrame.current);
    resizeFrame.current = window.requestAnimationFrame(() => {
      resizeFrame.current = null;
      getElectronAPI().resizeGhostMode({ width, height });
    });
  }, []);

  const beginResize = useCallback((event: ReactPointerEvent<HTMLButtonElement>) => {
    if (event.button !== 0) return;
    event.preventDefault();
    resizeOrigin.current = {
      pointerId: event.pointerId,
      x: event.screenX,
      y: event.screenY,
      width: window.innerWidth,
      height: window.innerHeight,
    };
    event.currentTarget.setPointerCapture(event.pointerId);
  }, []);

  const continueResize = useCallback((event: ReactPointerEvent<HTMLButtonElement>) => {
    const origin = resizeOrigin.current;
    if (!origin || origin.pointerId !== event.pointerId) return;
    requestResize(
      origin.width + event.screenX - origin.x,
      origin.height + event.screenY - origin.y,
    );
  }, [requestResize]);

  const finishResize = useCallback((event: ReactPointerEvent<HTMLButtonElement>) => {
    if (resizeOrigin.current?.pointerId !== event.pointerId) return;
    resizeOrigin.current = null;
    if (event.currentTarget.hasPointerCapture(event.pointerId)) {
      event.currentTarget.releasePointerCapture(event.pointerId);
    }
  }, []);

  const resizeWithKeyboard = useCallback((event: ReactKeyboardEvent<HTMLButtonElement>) => {
    const step = event.shiftKey ? 50 : 20;
    const widthDelta = event.key === 'ArrowRight' ? step : event.key === 'ArrowLeft' ? -step : 0;
    const heightDelta = event.key === 'ArrowDown' ? step : event.key === 'ArrowUp' ? -step : 0;
    if (!widthDelta && !heightDelta) return;
    event.preventDefault();
    getElectronAPI().resizeGhostMode({
      width: window.innerWidth + widthDelta,
      height: window.innerHeight + heightDelta,
    });
  }, []);

  return (
    <main className="flex h-full min-h-0 text-foreground">
      {/* The app's canvas with the floating panels' hairline edge, so the
          window follows the theme, light or dark. A touch more opaque than
          those panels, since the conversation sits on it; no outer shadow,
          which the transparent window would clip. */}
      <section
        className="ghost-mode-surface relative flex min-h-0 flex-1 flex-col overflow-hidden rounded-[calc(var(--radius)+4px)] border border-edge bg-background/96 text-foreground backdrop-blur-xl backdrop-saturate-150 dark:border-white/8 dark:shadow-[inset_0_1px_0_hsl(0_0%_100%/0.06)]"
      >
        <div className="ghost-mode-drag absolute inset-x-3 top-0 z-20 h-10 cursor-grab active:cursor-grabbing" aria-hidden>
          <span className="absolute left-1/2 top-2 h-1 w-10 -translate-x-1/2 rounded-full bg-foreground/20" />
        </div>

        <div className={cn(MENU_SURFACE_CLASS, 'ghost-mode-no-drag absolute right-3 top-3 z-30 flex items-center gap-1 p-1')}>
          <Button
            type="button"
            variant="ghost"
            size="icon-sm"
            aria-label={isHistoryOpen ? 'Hide Pet history' : 'Show Pet history'}
            title={isHistoryOpen ? 'Hide Pet history' : 'Show Pet history'}
            disabled={!invocation}
            onClick={() => setIsHistoryOpen((open) => !open)}
          >
            {isHistoryOpen
              ? <PanelLeftClose data-icon="inline-start" aria-hidden />
              : <History data-icon="inline-start" aria-hidden />}
          </Button>

          <Button
            type="button"
            variant="ghost"
            size="icon-sm"
            aria-label="Continue in Cairnly"
            title="Continue in Cairnly"
            disabled={!selectedChatId}
            onClick={continueInDesktop}
          >
            <ArrowUpRight data-icon="inline-start" aria-hidden />
          </Button>
          <Button
            type="button"
            variant="ghost"
            size="icon-sm"
            aria-label="Close Pet"
            title="Close Pet"
            onClick={() => void getElectronAPI().hideGhostMode()}
          >
            <X data-icon="inline-start" aria-hidden />
          </Button>
        </div>

        {!user?.id ? (
          <div className="flex min-h-0 flex-1 items-center justify-center p-8 text-center text-sm">
            Cairnly is still starting. Pet will be ready in a moment.
          </div>
        ) : snapshot.status === 'loading' || snapshot.status === 'idle' || (snapshot.status === 'ready' && (!invocation || !runtimeUrl)) ? (
          <div className="flex min-h-0 flex-1 items-center justify-center">
            <div className={cn(MENU_SURFACE_CLASS, 'flex items-center gap-2 px-4 py-3 text-sm text-muted-foreground')}>
              <LoaderCircle className="size-4 animate-spin" aria-hidden />
              Opening Pet chat…
            </div>
          </div>
        ) : snapshot.status === 'error' ? (
          <div className="flex min-h-0 flex-1 items-center justify-center p-8 text-center">
            <div className={cn(MENU_SURFACE_CLASS, 'flex max-w-md flex-col items-center gap-4 p-6')}>
              <p className="text-sm text-destructive">{snapshot.message}</p>
              <Button type="button" variant="outline" onClick={retryInvocation}>Try again</Button>
            </div>
          </div>
        ) : invocation && selectedChatId ? (
          <div className="min-h-0 flex-1 overflow-hidden">
            <ChatShell
              key={selectedChatId}
              workspaceId={invocation.workspaceId}
              chatId={selectedChatId}
              paneId="ghost-mode"
              showHeader={false}
              showEmptyState={false}
              initialFiles={initialFiles}
              initialFilesKey={invocation.invocationId}
              initialSubmission={selectedChatId === invocation.chatId && invocation.initialSubmission ? {
                ...invocation.initialSubmission,
                attachmentNames: invocation.initialSubmission.attachments?.map((file) => file.name),
                claim: () => getElectronAPI().claimGhostSubmission(invocation.initialSubmission!.id),
              } : undefined}
              onInitialFilesAttached={() => setAttachedInvocationId(invocation.invocationId)}
            />
          </div>
        ) : null}

        {isHistoryOpen && invocation && selectedChatId && (
          <aside className={cn(MENU_SURFACE_CLASS, 'ghost-mode-no-drag absolute inset-y-3 left-3 z-20 flex w-60 flex-col overflow-hidden')}>
            <div className="flex items-center gap-2 border-b border-border/60 px-2 py-2">
              <History className="size-4 text-muted-foreground" aria-hidden />
              <span className="min-w-0 flex-1 text-xs font-medium text-muted-foreground">Pet history</span>
            </div>
            <div className="flex min-h-0 flex-1 flex-col gap-0.5 overflow-y-auto p-2">
              {history.map((chat) => (
                <button
                  key={chat.chat_id}
                  type="button"
                  onClick={() => {
                    setSelectedChatId(chat.chat_id);
                    void getElectronAPI().selectGhostChat(chat.chat_id);
                    setIsHistoryOpen(false);
                  }}
                  className={cn(
                    'w-full truncate rounded-md px-2 py-2 text-left text-xs hover:bg-hover',
                    selectedChatId === chat.chat_id && 'state-selected',
                  )}
                >
                  {chat.title?.trim() || 'Pet chat'}
                </button>
              ))}
              {!chats.isLoading && history.length === 0 && (
                <p className="px-2 py-3 text-xs text-muted-foreground">No earlier chats</p>
              )}
              {chats.hasMore && (
                <button
                  type="button"
                  disabled={chats.isFetchingMore}
                  onClick={chats.loadMore}
                  className="w-full rounded-md px-2 py-2 text-left text-xs text-muted-foreground hover:bg-hover hover:text-foreground disabled:opacity-50"
                >
                  {chats.isFetchingMore ? 'Loading…' : 'Load earlier chats'}
                </button>
              )}
            </div>
          </aside>
        )}

        <button
          type="button"
          className="ghost-mode-resize-handle ghost-mode-no-drag absolute bottom-1 right-1 z-40 flex size-7 cursor-se-resize items-end justify-end rounded-md p-1.5 text-muted-foreground/60 hover:bg-hover hover:text-foreground"
          aria-label="Resize Pet"
          title="Drag to resize. Arrow keys resize in 20px steps."
          onPointerDown={beginResize}
          onPointerMove={continueResize}
          onPointerUp={finishResize}
          onPointerCancel={finishResize}
          onKeyDown={resizeWithKeyboard}
        >
          <span className="size-2.5 border-b-2 border-r-2 border-current" aria-hidden />
        </button>
      </section>
    </main>
  );
});
