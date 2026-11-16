import React, { useEffect } from 'react';
import { useTranslation } from 'react-i18next';
import type { IDockviewPanelProps } from 'dockview';
import { ConversationMiniDock } from './ConversationMiniDock';
import { ConversationVisibilityProvider } from './conversation-visibility';
import type { ChatPanelParams } from './dock-actions';
import { useChatTitle } from '@/features/chat/hooks/use-stream-state';

/**
 * One panel inside the outer ChatDock. Hosts a `ConversationMiniDock` keyed
 * to (paneId, workspaceId, chatId). Tools (terminal / git / browser) live
 * inside the mini-dock as a tabbed group.
 *
 * Subscribes to the chat's title via the stream manager and pushes it to
 * dockview via `props.api.setTitle` so the outer tab shows the chat name
 * instead of the random paneId. Only the title: the chat record is replaced
 * by every agent step's usage report, and the mini-dock's props (ids only)
 * hold still across those.
 */
export function ChatPanel(props: IDockviewPanelProps<ChatPanelParams>) {
  const { t } = useTranslation('chat');
  const { paneId, workspaceId, chatId } = props.params;
  const chatTitle = useChatTitle(workspaceId, chatId);

  useEffect(() => {
    const title = chatTitle?.trim() || t('new_chat_title');
    props.api.setTitle(title);
  }, [chatTitle, props.api, t]);

  if (!paneId || !workspaceId || !chatId) {
    return (
      <div className="flex h-full items-center justify-center text-xs text-muted-foreground">
        {t('invalid_pane_parameters')}
      </div>
    );
  }
  return (
    <ConversationVisibilityProvider api={props.api}>
      <ConversationMiniDock
        key={`${workspaceId}:${chatId}`}
        paneId={paneId}
        workspaceId={workspaceId}
        chatId={chatId}
      />
    </ConversationVisibilityProvider>
  );
}
