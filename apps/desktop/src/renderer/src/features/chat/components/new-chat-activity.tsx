import { memo, useMemo, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { ChevronRightIcon } from 'lucide-react';
import { cn } from '@/lib/utils';
import { formatTimestamp } from '@/lib/date';
import { useTimestampCopy } from '@/hooks/use-timestamp-copy';
import { useWorkspaceChats } from '@/features/workspace/hooks/use-workspace-chats';
import { WorkspaceIcon } from '@/features/workspace/components/WorkspaceIcon';
import {
  useWorkspaceDirectory,
  type WorkspaceDirectoryEntry,
} from '@/features/workspace/hooks/use-workspace-directory';
import {
  ChatAttentionIndicator,
  chatNotificationLabel,
} from '@/features/notifications/components/ChatAttentionIndicator';
import {
  countChatAttention,
  sortChatAttention,
  type ChatAttentionItem,
} from '@/features/notifications/chat-attention';
import { useChatAttentionItems } from '@/features/notifications/hooks/use-chat-attention-items';
import { useActiveSpace } from '@/providers/space-provider';

/** Rows the list shows before it scrolls. */
const MAX_ROWS = 8;
/** Recent chats offered when nothing needs attention. */
const RECENT_ROWS = 4;
/** Rows the list keeps when it shares the width with another column. */
const COLUMN_ROWS = 3;

type ActivityRow = {
  key: string;
  workspaceId: string;
  chatId: string;
  title: string;
  category: ChatAttentionItem['category'] | null;
  /** Trailing detail: why it needs you, or when it finished. */
  detail: string;
};

/**
 * The New chat page's inbox: every chat, in any project, that is waiting on
 * you, working, or finished while you were away — most urgent first, each
 * with its project so it can be told apart from the chat you are about to
 * start. When nothing needs attention it offers the selected project's most
 * recent chats instead. A lightweight list of names (no card chrome), behind
 * a memo boundary: the live inputs arrive through `useChatAttentionItems`,
 * whose stream-store subscription is a primitive signature, so token deltas
 * never re-render it.
 *
 * Given a column to share the width with (`aside`), the two sit side by
 * side, each keeping three two-line rows.
 */
export const NewChatActivityCards = memo(function NewChatActivityCards({
  workspaceId,
  runtimeUrl,
  enabled,
  isRemote,
  onOpenChat,
  aside = null,
}: {
  /** The project the new chat is for; its recent chats are the fallback. */
  workspaceId: string | null;
  runtimeUrl: string | null;
  enabled: boolean;
  isRemote: boolean;
  onOpenChat: (workspaceId: string, chatId: string) => void;
  /** A column beside the list. Pass a stable element, or the memo breaks. */
  aside?: ReactNode;
}) {
  const { t } = useTranslation(['chat', 'sidebar']);
  const timestampCopy = useTimestampCopy();
  const directory = useWorkspaceDirectory();
  const { activeSpace } = useActiveSpace();
  const attention = useChatAttentionItems(activeSpace.workspaceIds);
  const counts = countChatAttention(attention);
  const workspaceChats = useWorkspaceChats(
    runtimeUrl,
    workspaceId,
    workspaceId ?? '',
    enabled && attention.length === 0,
    isRemote,
  );

  const rows = useMemo<ActivityRow[]>(() => {
    if (attention.length > 0) {
      return sortChatAttention(attention).slice(0, MAX_ROWS).map((item) => ({
        key: `${item.workspaceId}:${item.chatId}`,
        workspaceId: item.workspaceId,
        chatId: item.chatId,
        title: item.title || t('chat:new_chat_title'),
        category: item.category,
        detail: item.category === 'turn.completed' && item.occurredAt
          ? formatTimestamp(new Date(item.occurredAt).toISOString(), timestampCopy)
          : chatNotificationLabel(t, item.category),
      }));
    }
    if (!workspaceId) return [];
    const data = workspaceChats.data;
    const recent = data ? [...data.pinnedChats, ...data.recentChats] : [];
    return recent
      .sort((left, right) => Date.parse(right.updated_at ?? '') - Date.parse(left.updated_at ?? ''))
      .slice(0, RECENT_ROWS)
      .map((chat) => ({
        key: `${workspaceId}:${chat.chat_id}`,
        workspaceId,
        chatId: chat.chat_id,
        title: chat.title?.trim() || t('chat:new_chat_title'),
        category: null,
        detail: chat.updated_at ? formatTimestamp(chat.updated_at, timestampCopy) : '',
      }));
  }, [attention, t, timestampCopy, workspaceChats.data, workspaceId]);

  const columns = Boolean(aside);
  if (rows.length === 0) {
    return columns ? <div className="mx-auto mt-8 w-full max-w-3xl px-2">{aside}</div> : null;
  }
  const showingAttention = attention.length > 0;

  const list = (
    <section
      className={columns ? 'min-w-0' : 'mx-auto mt-8 w-full max-w-3xl px-2'}
      aria-label={showingAttention ? t('chat:needs_attention') : t('chat:new_chat_recent')}
      data-new-chat-activity={showingAttention ? 'attention' : 'recent'}
    >
      <div className="mb-1.5 flex min-w-0 items-center gap-2 px-1.5 text-xs text-muted-foreground">
        <h2 className="font-medium text-foreground">
          {showingAttention ? t('chat:new_chat_activity') : t('chat:new_chat_recent')}
        </h2>
        {showingAttention && (
          <span className="flex min-w-0 items-center gap-2 truncate tabular-nums">
            {counts.needsYou > 0 && (
              <CountLabel tone="text-warning">{t('sidebar:hover_status_needs_you', { count: counts.needsYou })}</CountLabel>
            )}
            {counts.running > 0 && (
              <CountLabel tone="text-primary">{t('sidebar:hover_status_running', { count: counts.running })}</CountLabel>
            )}
            {counts.unread > 0 && (
              <CountLabel tone="text-success">{t('sidebar:hover_status_unread', { count: counts.unread })}</CountLabel>
            )}
          </span>
        )}
      </div>
      <ul className={cn('flex flex-col gap-0.5', !columns && 'max-h-48 overflow-y-auto pr-1')}>
        {(columns ? rows.slice(0, COLUMN_ROWS) : rows).map((row) => (
          <li key={row.key}>
            <ActivityRowButton
              row={row}
              workspace={directory.get(row.workspaceId) ?? null}
              showWorkspace={showingAttention}
              stacked={columns}
              onOpenChat={onOpenChat}
            />
          </li>
        ))}
      </ul>
    </section>
  );
  if (!columns) return list;
  return (
    <div className="mx-auto mt-8 grid w-full max-w-3xl gap-x-6 gap-y-6 px-2 sm:grid-cols-2" data-new-chat-columns>
      {list}
      {aside}
    </div>
  );
});

function CountLabel({ tone, children }: { tone: string; children: string }) {
  return (
    <span className="flex shrink-0 items-center gap-1">
      <span aria-hidden className="text-muted-foreground/40">·</span>
      <span className={cn('font-medium', tone)}>{children}</span>
    </span>
  );
}

const ActivityRowButton = memo(function ActivityRowButton({
  row,
  workspace,
  showWorkspace,
  stacked = false,
  onOpenChat,
}: {
  row: ActivityRow;
  workspace: WorkspaceDirectoryEntry | null;
  showWorkspace: boolean;
  /** Two lines, to sit beside another column: the title, then its project and when or why. */
  stacked?: boolean;
  onOpenChat: (workspaceId: string, chatId: string) => void;
}) {
  const detailTone = row.category === 'approval.required' || row.category === 'question.pending' || row.category === 'plan.ready'
    ? 'text-warning'
    : 'text-muted-foreground/70';
  // The full list keeps a slot for the indicator so its rows line up; the
  // stacked rows of a recent list drop it, to sit level with their heading.
  const indicator = row.category
    ? <ChatAttentionIndicator category={row.category} decorative />
    : stacked ? null : <span aria-hidden className="h-3 w-3 shrink-0" />;
  const chevron = (
    <ChevronRightIcon
      className={cn(
        'size-3.5 shrink-0 opacity-0 transition-[opacity,transform] group-hover:translate-x-0.5 group-hover:opacity-60',
        stacked && 'mt-1',
      )}
      aria-hidden
    />
  );
  return (
    <button
      type="button"
      onClick={() => onOpenChat(row.workspaceId, row.chatId)}
      className={cn(
        'group flex w-full min-w-0 gap-2 rounded-md px-1.5 text-left text-sm text-muted-foreground transition-colors hover:bg-hover hover:text-foreground focus-visible:outline-hidden focus-visible:ring-1 focus-visible:ring-ring',
        stacked ? 'items-start py-1.5' : 'min-h-8 items-center py-1',
      )}
      aria-label={workspace ? `${row.title} — ${workspace.label}` : row.title}
      data-activity-category={row.category ?? 'recent'}
    >
      {stacked ? indicator && <span className="mt-1 flex shrink-0">{indicator}</span> : indicator}
      <WorkspaceIcon appearance={workspace?.appearance} className={cn('size-3.5! shrink-0', stacked && 'mt-0.5')} />
      {stacked ? (
        <span className="flex min-w-0 flex-1 flex-col">
          <span className="truncate text-foreground/90">{row.title}</span>
          <span className="truncate text-xs text-muted-foreground/70">
            {workspace?.label}
            {workspace && row.detail && ' · '}
            {row.detail && <span className={detailTone}>{row.detail}</span>}
          </span>
        </span>
      ) : (
        <>
          <span className="min-w-0 flex-1 truncate text-foreground/90">{row.title}</span>
          {showWorkspace && workspace && (
            <span className="max-w-36 shrink-0 truncate text-xs text-muted-foreground/70">{workspace.label}</span>
          )}
          {row.detail && <span className={cn('shrink-0 text-xs', detailTone)}>{row.detail}</span>}
        </>
      )}
      {chevron}
    </button>
  );
});
