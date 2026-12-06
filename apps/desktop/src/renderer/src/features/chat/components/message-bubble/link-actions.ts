/**
 * Where a link clicked in the transcript goes — markdown links and the file
 * paths / URLs tool results list. Web URLs open in the pane's integrated
 * browser (cmd/ctrl-click, or no pane: the OS browser), workspace files in
 * the Files pane. Anything we can't keep in-app (mailto/tel) falls back to the
 * OS handler. Absolute paths outside the workspace are swallowed, never
 * shell-opened (security). The pure classification/resolution helpers live in
 * `./link-routing` (unit-tested separately).
 */

import type React from 'react';
import { getElectronAPI } from '@/lib/rpc';
import { openFileInFilesPane, openUrlInBrowserPane } from '@/chat-dock/dock-actions';
import type { ChatSession } from '@/features/chat/providers/chat-session-context';
import { isOsHandledScheme, isWebUrl, looksLikePath, toWorkspaceRelative } from './link-routing';
import { parseChatDeepLink, parseChatRoute } from '@shared/chat-route';
import { getHostStateSnapshot } from '@/providers/host-state-provider';
import { requestChatNavigation } from '@/lib/host-navigation';
import { notify } from '@/features/notifications/notification-toast';
import i18n from 'i18next';

type LinkClick = Pick<React.MouseEvent, 'metaKey' | 'ctrlKey'> & {
  currentTarget?: Pick<HTMLElement, 'isConnected' | 'checkVisibility'>;
};

/**
 * Returns true when the click was handled in-app (caller should
 * `preventDefault`), false to let the anchor's default behavior run.
 */
export function routeChatLink(
  href: string,
  event: LinkClick,
  session: ChatSession | null,
  onRegistered?: () => Promise<unknown>,
): boolean {
  if (parseChatDeepLink(href) || parseChatRoute(href)) {
    // Capture the DOM source before React clears event.currentTarget. An async
    // response cannot navigate a closed/hidden pane or a replacement account.
    const anchor = event.currentTarget;
    const actor = getHostStateSnapshot().user?.id;
    const isCurrent = () => getHostStateSnapshot().user?.id === actor && (!anchor
      || (anchor.isConnected && (!anchor.checkVisibility || anchor.checkVisibility({ checkVisibilityCSS: true, checkOpacity: true }))));
    const onError = () => { if (isCurrent()) notify.danger(i18n.t('chat:chat_link_failed')); };
    try {
      void getElectronAPI().openChatDeepLink({
        url: href,
        ...(session ? { sourceWorkspaceId: session.workspaceId, sourceChatId: session.chatId } : {}),
      }).then(async target => {
        if (!isCurrent()) return;
        if (target.registered && onRegistered) await onRegistered();
        if (isCurrent()) requestChatNavigation(target);
      }).catch(onError);
    } catch { onError(); }
    return true;
  }
  if (/^cairnly:/i.test(href)) return true;
  // Web URLs → integrated browser. cmd/ctrl-click or no pane → OS browser.
  if (isWebUrl(href)) {
    const viaPane = Boolean(session?.paneId) && !event.metaKey && !event.ctrlKey;
    if (viaPane && openUrlInBrowserPane(session?.paneId, href)) return true;
    void getElectronAPI().openExternalUrl(href);
    return true;
  }

  // mailto/tel → OS handler (can't render in a webview).
  if (isOsHandledScheme(href)) {
    void getElectronAPI().openExternalUrl(href);
    return true;
  }

  // In-page anchors / query fragments → default behavior.
  if (href.startsWith('#') || href.startsWith('?')) return false;

  // File reference → integrated file viewer (workspace-internal only).
  const rel = toWorkspaceRelative(href, session?.workspaceRoot ?? null);
  if (rel) {
    if (session?.paneId) openFileInFilesPane(session.paneId, rel);
    return true; // swallow even without a pane — don't navigate the SPA
  }

  // Looks like a path but resolves outside the workspace (or root unknown):
  // swallow to avoid a bogus SPA navigation; never shell-open arbitrary paths.
  return looksLikePath(href);
}

/** True when a tool-reported path is a workspace file the Files pane can open. */
export function canOpenWorkspacePath(path: string, session: ChatSession | null): boolean {
  return Boolean(session?.paneId) && toWorkspaceRelative(path, session?.workspaceRoot ?? null) !== null;
}
