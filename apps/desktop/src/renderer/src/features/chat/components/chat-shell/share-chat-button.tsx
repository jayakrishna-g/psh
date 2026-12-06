/**
 * "Share" control in ChatPanelHeader.
 *
 * Publishes a read-only snapshot of the chat to Cairnly web through the runtime,
 * which uploads the transcript under the signed-in user and returns the
 * permalink. The popover itself is shared with artifacts (ShareLinkPopover).
 */

import { useTranslation } from 'react-i18next';
import { Share2Icon } from 'lucide-react';
import { deleteChatShare, fetchChatShare, shareChat } from 'cairnly-runtime-bindings/api';

import { useRuntimeUrlForWorkspace } from '@/providers/host-state-provider';
import { useCloudAccount } from '@/providers/cloud-account';
import { shareChatErrorKey } from '@/features/share/share-error';
import { ShareLinkPopover } from '@/features/share/share-link-popover';
import { Button } from '@/ui/button';
import { cn } from '@/lib/utils';
import { DETAIL_ROW_ACTION_CLASS, DETAIL_ROW_ICON_CLASS } from '@/ui/detail-row';

type ShareChatButtonProps = {
  workspaceId: string;
  chatId: string;
  isStreaming?: boolean;
  /** A header button (default), or a row of the chat's details card. */
  variant?: 'button' | 'row';
};

export function chatShareQueryKey(runtimeUrl: string | null, workspaceId: string, chatId: string) {
  return ['chat-share', runtimeUrl, workspaceId, chatId] as const;
}

export function ShareChatButton({ workspaceId, chatId, isStreaming = false, variant = 'button' }: ShareChatButtonProps) {
  const { t, i18n } = useTranslation('chat');
  const runtimeUrl = useRuntimeUrlForWorkspace(workspaceId);
  // Share links are hosted by Cairnly Cloud; hide sharing while not connected.
  const cloudConnected = Boolean(useCloudAccount());
  if (!cloudConnected) return null;

  return (
    <ShareLinkPopover
      subject="chat"
      queryKey={chatShareQueryKey(runtimeUrl, workspaceId, chatId)}
      ready={Boolean(runtimeUrl)}
      load={() => fetchChatShare(runtimeUrl!, workspaceId, chatId)}
      publish={() => shareChat(runtimeUrl!, workspaceId, chatId)}
      remove={() => deleteChatShare(runtimeUrl!, workspaceId, chatId)}
      errorKey={shareChatErrorKey}
      snapshot={(share) =>
        t('share_chat_snapshot', {
          count: share.message_count,
          time: new Date(share.updated_at).toLocaleString(i18n.language),
        })
      }
      note={isStreaming ? t('share_chat_streaming_note') : null}
      trigger={(label) => variant === 'row' ? (
        // A row of the chat's details card.
        <button
          type="button"
          className={DETAIL_ROW_ACTION_CLASS}
          disabled={!runtimeUrl}
          data-share-row
        >
          <Share2Icon size="1em" aria-hidden className={cn(DETAIL_ROW_ICON_CLASS, 'text-muted-foreground')} />
          <span className="truncate">{label}</span>
        </button>
      ) : (
        <Button
          variant="ghost"
          size="xs"
          className="text-muted-foreground"
          disabled={!runtimeUrl}
          title={label}
          aria-label={label}
        >
          <Share2Icon size="1em" />
          <span>{label}</span>
        </Button>
      )}
    />
  );
}
