import { useEffect, useState } from 'react';
import { FilePlusIcon, LoaderCircleIcon, MessageCirclePlusIcon, XIcon } from 'lucide-react';
import { DockviewDefaultTab, type IDockviewPanelHeaderProps } from 'dockview';
import type { DockSurfacePanelParams } from '@shared/surface-display-types';
import { FileTypeIcon } from '@/features/files/components/FileTypeIcon';
import { useChatHasPendingPlan } from '@/features/chat/hooks/use-stream-state';
import { useChatNotificationCategory } from '@/features/chat/hooks/use-chat-attention';
import { ChatAttentionIndicator } from '@/features/notifications/components/ChatAttentionIndicator';
import i18n from '@/lib/i18n';
import { MINI_DOCK_ADD_PANEL_COMPONENT, closeMiniDockPanel } from './dock-actions';
import { getSurfaceIcon, surfaceUsesFavicon } from './surface-component-registry';
import { PANE_CHAT_TAB_ID, isChatTabPanelId } from './tool-panels';

type PanelParams = DockSurfacePanelParams;

/** The chat a chat tab shows: another chat it hosts, or the pane's own. */
export function chatTabTarget(params: PanelParams): { workspaceId: string; chatId: string } {
  return params.hostedWorkspaceId && params.hostedChatId
    ? { workspaceId: params.hostedWorkspaceId, chatId: params.hostedChatId }
    : { workspaceId: params.workspaceId, chatId: params.chatId };
}

/** Working / needs-you / unread, on a chat tab the reader isn't looking at. */
function ChatTabStatus({ workspaceId, chatId }: { workspaceId: string; chatId: string }) {
  const hasPendingPlan = useChatHasPendingPlan(workspaceId, chatId);
  const category = useChatNotificationCategory(workspaceId, chatId, hasPendingPlan);
  return category ? <ChatAttentionIndicator category={category} className="ml-1" /> : null;
}

/**
 * A workbench tab: its surface's icon (or the page's favicon, the file's
 * type, a loading spinner), the title, a chat's live status and the close
 * control, which a dirty file trades for its unsaved dot.
 */
export function WorkbenchTab(props: IDockviewPanelHeaderProps<PanelParams>) {
  const isFileTab = props.api.component === 'tool-file'
    || (props.api.component === 'tool-files' && Boolean(props.params?.filePath));
  const fileDirty = isFileTab && props.params?.fileDirty === true;
  const newChatDraft = props.params?.newChatDraft === true;
  const Icon = props.api.component === MINI_DOCK_ADD_PANEL_COMPONENT
    ? FilePlusIcon
    : newChatDraft
      ? MessageCirclePlusIcon
      : getSurfaceIcon(props.api.component);
  const favicon = surfaceUsesFavicon(props.api.component) ? props.params?.favicon : undefined;
  const [faviconError, setFaviconError] = useState(false);
  // Reset the error flag whenever the favicon URL changes (new page / tab).
  useEffect(() => { setFaviconError(false); }, [favicon]);
  const showFavicon = Boolean(favicon) && !faviconError;
  // Progress belongs on the tab, not just in the toolbar: a background tab that
  // is still loading looks identical to a finished one otherwise.
  const loading = props.params?.browserLoading === true;
  return (
    <div className="dv-icon-tab flex h-full w-full items-center">
      {loading ? (
        <LoaderCircleIcon className="size-3 shrink-0 animate-spin" aria-hidden />
      ) : showFavicon ? (
        <img
          src={favicon}
          alt=""
          aria-hidden
          className="size-3 shrink-0 rounded-sm object-contain"
          onError={() => setFaviconError(true)}
        />
      ) : isFileTab ? (
        <FileTypeIcon path={props.params?.filePath} />
      ) : Icon ? (
        // The tab's own colour: muted in the background, full on the active tab.
        <Icon className="size-3 shrink-0" aria-hidden />
      ) : null}
      <DockviewDefaultTab {...props} hideClose />
      {isChatTabPanelId(props.api.id) && !newChatDraft && <ChatTabStatus {...chatTabTarget(props.params)} />}
      {!fileDirty && props.api.id !== PANE_CHAT_TAB_ID && <button type="button" data-tab-close
        className="ml-1 flex size-4 shrink-0 items-center justify-center rounded transition-opacity hover:bg-hover"
        title={i18n.t('chat:close')} aria-label={`${i18n.t('chat:close')}: ${props.api.title}`}
        onPointerDown={(event) => event.preventDefault()}
        onClick={(event) => { event.stopPropagation(); closeMiniDockPanel(props.params.paneId, props.api.id); }}>
        <XIcon className="size-3" aria-hidden />
      </button>}
      {fileDirty && (
        <button
          type="button"
          className="dv-file-tab-dirty-action"
          data-file-tab-dirty
          title={i18n.t('chat:file_unsaved')}
          aria-label={`${i18n.t('chat:close')}: ${i18n.t('chat:file_unsaved')}`}
          onPointerDown={(event) => event.preventDefault()}
          onClick={(event) => {
            event.preventDefault();
            props.api.updateParameters({
              ...props.api.getParameters<PanelParams>(),
              fileCloseRequested: true,
            });
          }}
        >
          <span className="dv-file-tab-dirty-dot" aria-hidden />
        </button>
      )}
    </div>
  );
}
