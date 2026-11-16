import { memo } from 'react';
import { MessageCircleMore } from 'lucide-react';
import type { ChatEntry } from '@/features/chat/lib/chat-entries';
import { useChatNotificationCategory } from '@/features/chat/hooks/use-chat-attention';
import { ChatAttentionIndicator } from '@/features/notifications/components/ChatAttentionIndicator';
import { cn } from '@/lib/utils';
import { CommandItem } from '@/ui/command';
import { Kbd } from '@/ui/kbd';

/** The palette's item value for a chat; unique across projects. */
export function chatItemValue(chat: Pick<ChatEntry, 'workspaceId' | 'chatId'>): string {
  return `chat:${chat.workspaceId}:${chat.chatId}`;
}

/**
 * A chat in the palette: the number key that opens it where other rows have
 * an icon (the chat icon when it has none: the chat on screen, or past
 * nine), its title, its live state (the sidebar's own indicator: running,
 * needs you, unread) and its project.
 */
export const PaletteChatItem = memo(function PaletteChatItem({
  chat,
  number = null,
  keyShortcut,
  onSelect,
}: {
  chat: ChatEntry;
  number?: number | null;
  /** The number key as `aria-keyshortcuts` spells it, e.g. "Meta+1". */
  keyShortcut?: string;
  onSelect: () => void;
}) {
  const category = useChatNotificationCategory(chat.workspaceId, chat.chatId);
  return (
    <CommandItem
      value={chatItemValue(chat)}
      onSelect={onSelect}
      data-current={chat.current || undefined}
      aria-keyshortcuts={keyShortcut}
      className="gap-3 px-3 py-2"
    >
      {number === null ? (
        <MessageCircleMore className="text-muted-foreground" />
      ) : (
        <Kbd aria-hidden data-chat-number={number} className="size-4 min-w-4 shrink-0 px-0 text-2xs">
          {number}
        </Kbd>
      )}
      <span className={cn('min-w-0 flex-1 truncate', chat.current && 'text-muted-foreground')}>
        {chat.title}
      </span>
      {category && <ChatAttentionIndicator category={category} className="[&_svg]:size-3!" />}
      {chat.workspaceLabel && (
        <span className="max-w-[40%] shrink-0 truncate text-xs text-muted-foreground">
          {chat.workspaceLabel}
        </span>
      )}
    </CommandItem>
  );
});
