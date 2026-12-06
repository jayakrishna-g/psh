import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { fetchChatHistory, isRuntimeError } from 'cairnly-runtime-bindings/api';
import { isActiveStreamState } from 'cairnly-runtime-bindings/stream-manager';
import { desktopStreamManager, desktopStreamRegistry, type DesktopChatTarget } from '@/lib/desktop-stream-manager';
import { fetchChatWindow } from '@/lib/chat-hydration';

/** Rows from the top of what is loaded at which the earlier turns are fetched. */
export const OLDER_HISTORY_PREFETCH_ROWS = 6;
export const OLDER_HISTORY_RETRY_MS = 5_000;

/**
 * Page a chat's earlier turns in while the reader nears the top of what is
 * loaded. A chat opens with its newest turns only; each page brings the turns
 * before them until the start of the chat, one page at a time.
 */
export function useOlderHistory({
  target,
  historyBefore,
  nearTop,
  visible = true,
  beforePrepend,
}: {
  target: DesktopChatTarget | null;
  historyBefore: string | null;
  /** The transcript has settled and its first rows are (nearly) on screen. */
  nearTop: boolean;
  /**
   * Whether the pane is shown. A hidden pane keeps its last scroll range, so
   * it would otherwise go on paging the whole history in behind the scenes.
   */
  visible?: boolean;
  /** Called just before a page joins the transcript (to note the reading position). */
  beforePrepend: () => void;
}): { loading: boolean } {
  const beforePrependRef = useRef(beforePrepend);
  useLayoutEffect(() => {
    beforePrependRef.current = beforePrepend;
  });
  const [loading, setLoading] = useState(false);
  // Bumped when a failed page's back-off ends, so a reader who stays near
  // the top gets the retry without having to scroll.
  const [retry, setRetry] = useState(0);
  // The cursor whose page failed, until its back-off ends.
  const failedRef = useRef<string | null>(null);
  // The cursor last paged past: the store publishes the next one a frame
  // later, and the same page must not be fetched again meanwhile.
  const loadedRef = useRef<string | null>(null);
  const mountedRef = useRef(true);
  const retryTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      if (retryTimerRef.current !== null) clearTimeout(retryTimerRef.current);
    };
  }, []);

  // `loading` is a dependency: when a page lands, this runs again and fetches
  // the next while the reader is still near the top. A page is never dropped
  // when the reader moves meanwhile; the store ignores one whose cursor a
  // re-read replaced.
  useEffect(() => {
    if (!target || !historyBefore || !nearTop || !visible || loading) return;
    if (loadedRef.current !== historyBefore) loadedRef.current = null;
    if (failedRef.current === historyBefore || loadedRef.current === historyBefore) return;
    const before = historyBefore;
    setLoading(true);
    void loadOlderPage(target, before, () => beforePrependRef.current())
      .then((applied) => {
        if (applied) loadedRef.current = before;
      })
      .catch(() => {
        failedRef.current = before;
        if (retryTimerRef.current !== null) clearTimeout(retryTimerRef.current);
        retryTimerRef.current = setTimeout(() => {
          retryTimerRef.current = null;
          failedRef.current = null;
          if (mountedRef.current) setRetry((value) => value + 1);
        }, OLDER_HISTORY_RETRY_MS);
      })
      .finally(() => {
        if (mountedRef.current) setLoading(false);
      });
  }, [historyBefore, loading, nearTop, retry, target, visible]);

  return { loading };
}

/**
 * One page of earlier turns into the store; true when it was applied. Nothing
 * is written once the session or the workspace's runtime changed while the
 * page was in flight: the same chat id and cursor may then belong to another
 * account or runtime.
 */
export async function loadOlderPage(target: DesktopChatTarget, before: string, beforePrepend: () => void): Promise<boolean> {
  const stillOwned = desktopStreamRegistry.captureTargetOwnership(target);
  try {
    const page = await fetchChatHistory(target.runtimeUrl, target.workspaceId, target.chatId, { before });
    if (!stillOwned()) return false;
    // The reading position from right now, not the last scroll frame: a fast
    // page can land before that frame ran.
    beforePrepend();
    return desktopStreamManager.prependHistory(target, before, page);
  } catch (error) {
    if (!isRuntimeError(error) || error.status !== 409) throw error;
    // Edited or truncated since the cursor was issued: the turns paged in so
    // far may be stale too. Start over from the newest turns.
    if (!stillOwned()) return false;
    const before = desktopStreamRegistry.getState(target);
    const record = await fetchChatWindow(target.runtimeUrl, target.workspaceId, target.chatId);
    if (!stillOwned()) return false;
    // A turn that ran meanwhile is newer than this read: try again later
    // (the paging back-off) rather than replace it. Other state that moved
    // (background tasks, an approval) is kept on top of the record.
    const now = desktopStreamRegistry.getState(target);
    if (now.messages !== before.messages || isActiveStreamState(now)) throw error;
    desktopStreamManager.hydrateFromRecord(target, record, { replaceEarlier: true, keepNewer: now !== before });
    return true;
  }
}
