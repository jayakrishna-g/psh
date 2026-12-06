import React, { useEffect, useMemo, useState } from 'react';
import { Archive, ArrowLeft, MessageSquare, MoreHorizontal, Pin, PinOff, Pencil } from 'lucide-react';

import type { ChatSummary } from 'cairnly-runtime-bindings';
import { WORKSPACE_HISTORY_PAGE_SIZE, nextWorkspaceHistoryLimit } from 'cairnly-runtime-bindings/chat-history';
import type { WebviewToHostMessage } from '../../../../shared/protocol';
import { Input } from '@/components/ui/input';
import { groupByTime, relativeTime } from '@/lib/timeGroup';
import { cn } from '@/lib/utils';

const historyActionClass = 'inline-flex items-center justify-center min-h-6 min-w-6 p-0 border border-transparent rounded-[5px] bg-transparent text-muted-foreground transition-colors hover:text-foreground hover:border-ring hover:bg-accent';

export function ChatHistory({
  recentChats,
  pinnedChats,
  activeChatId,
  streamingChatIds,
  openChatIds,
  chatBrowseQuery,
  chatBrowseLimit,
  chatBrowseHasMore,
  onClose,
  onPostMessage,
  showHeader = true,
}: {
  recentChats: ChatSummary[];
  pinnedChats: ChatSummary[];
  activeChatId: string | null;
  streamingChatIds: string[];
  openChatIds: Set<string>;
  chatBrowseQuery: string;
  chatBrowseLimit: number;
  chatBrowseHasMore: boolean;
  onClose: () => void;
  onPostMessage: (message: WebviewToHostMessage) => void;
  showHeader?: boolean;
}) {
  const [query, setQuery] = useState(chatBrowseQuery);
  const [renamingChatId, setRenamingChatId] = useState<string | null>(null);
  const [renameValue, setRenameValue] = useState('');

  const groups = useMemo(() => groupByTime(recentChats, (c) => c.updated_at), [recentChats]);

  useEffect(() => {
    setQuery(chatBrowseQuery);
  }, [chatBrowseQuery]);

  function submitRename() {
    if (!renamingChatId || !renameValue.trim()) {
      setRenamingChatId(null);
      return;
    }
    onPostMessage({ type: 'renameChat', chatId: renamingChatId, title: renameValue.trim() });
    setRenamingChatId(null);
    setRenameValue('');
  }

  function renderRow(chat: ChatSummary) {
    const isActive = chat.chat_id === activeChatId;
    const isOpen = openChatIds.has(chat.chat_id);
    const isStreaming = streamingChatIds.includes(chat.chat_id);

    if (renamingChatId === chat.chat_id) {
      return (
        <div key={chat.chat_id} className="grid grid-cols-[minmax(0,1fr)_auto] gap-1.5 items-center px-2.5 py-2 rounded-lg bg-accent/[0.28]">
          <Input
            value={renameValue}
            onChange={(event) => setRenameValue(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === 'Enter') submitRename();
              if (event.key === 'Escape') setRenamingChatId(null);
            }}
            className="min-h-7 px-2.5 text-inherit"
            autoFocus
          />
          <div className="flex gap-0.5 items-center opacity-100 pointer-events-auto">
            <button type="button" className={historyActionClass} onClick={submitRename}>Save</button>
            <button type="button" className={historyActionClass} onClick={() => setRenamingChatId(null)}>Cancel</button>
          </div>
        </div>
      );
    }

    return (
      <div
        key={chat.chat_id}
        className={[
          'group grid grid-cols-[minmax(0,1fr)_auto] gap-1.5 items-center px-2.5 py-2 rounded-lg bg-transparent transition-colors hover:bg-accent/[0.60]',
          isOpen && !isActive && 'bg-accent/[0.14]',
          isActive && 'bg-accent/[0.28]',
        ].filter(Boolean).join(' ')}
      >
        <button
          type="button"
          onClick={() => {
            onPostMessage({ type: 'openChat', chatId: chat.chat_id });
            onClose();
          }}
          className="flex gap-2 items-center min-w-0 text-left"
        >
          <span className="text-muted-foreground flex items-center justify-center shrink-0">
            {isStreaming ? (
              <span className="relative flex h-2 w-2">
                <span className="absolute inline-flex h-full w-full animate-ping rounded-full bg-green-400 opacity-75" />
                <span className="relative inline-flex h-2 w-2 rounded-full bg-green-500" />
              </span>
            ) : (
              <MessageSquare size={13} />
            )}
          </span>
          <span className="overflow-hidden text-ellipsis whitespace-nowrap flex-1 min-w-0">{chat.title || chat.chat_id}</span>
          {isOpen && !isActive && (
            <span className="text-muted-foreground text-[0.74em] shrink-0">Open</span>
          )}
          <span className="text-muted-foreground text-[0.8em] shrink-0">{relativeTime(chat.updated_at)}</span>
        </button>
        <div className="flex gap-0.5 items-center opacity-0 pointer-events-none group-hover:opacity-100 group-hover:pointer-events-auto transition-opacity">
          <button
            type="button"
            className={historyActionClass}
            aria-label={chat.is_pinned ? 'Unpin' : 'Pin'}
            title={chat.is_pinned ? 'Unpin' : 'Pin'}
            onClick={() => onPostMessage({ type: 'pinChat', chatId: chat.chat_id, pinned: !chat.is_pinned })}
          >
            {chat.is_pinned ? <PinOff size={13} /> : <Pin size={13} />}
          </button>
          <button
            type="button"
            className={historyActionClass}
            aria-label="Rename"
            title="Rename"
            onClick={() => {
              setRenamingChatId(chat.chat_id);
              setRenameValue(chat.title || '');
            }}
          >
            <Pencil size={13} />
          </button>
          <button
            type="button"
            className={[historyActionClass, 'hover:text-destructive hover:border-destructive/50'].join(' ')}
            aria-label="Archive"
            title="Archive"
            onClick={() => onPostMessage({ type: 'archiveChat', chatId: chat.chat_id })}
          >
            <Archive size={13} />
          </button>
        </div>
      </div>
    );
  }

  return (
    <div
      className={cn(
        'flex min-h-0 flex-col bg-[var(--vscode-sideBar-background)]',
        showHeader ? 'absolute inset-0 z-20' : 'h-full',
      )}
    >
      {showHeader && (
        <div className="flex items-center justify-between px-2 py-1.5">
          <button
            type="button"
            onClick={onClose}
            className="flex items-center gap-1.5 px-2 py-1 rounded-md font-semibold text-foreground hover:bg-accent transition-colors"
            aria-label="Back to chat"
          >
            <ArrowLeft size={13} />
            <span>Chat History</span>
          </button>
        </div>
      )}
      <div className="flex gap-1.5 px-2.5 py-2">
        <Input
          value={query}
          onChange={(e) => {
            const nextQuery = e.target.value;
            setQuery(nextQuery);
            onPostMessage({
              type: 'browseChats',
              query: nextQuery,
              scope: 'workspace',
              limit: WORKSPACE_HISTORY_PAGE_SIZE,
            });
          }}
          placeholder="Search chats"
          className="flex-1 h-7 px-2"
        />
      </div>
      <div className="flex-1 overflow-y-auto px-3 pb-3">
        {pinnedChats.length === 0 && groups.length === 0 && (
          <p className="text-muted-foreground py-4 text-center">No chats found.</p>
        )}
        {pinnedChats.length > 0 && (
          <div className="mb-4">
            <div className="text-muted-foreground text-[0.8em] font-semibold tracking-wider uppercase px-2.5 py-1.5">
              Pinned
            </div>
            <div className="grid gap-1.5">
              {pinnedChats.map(renderRow)}
            </div>
          </div>
        )}
        {groups.map(({ category, items }) => (
          <div key={category} className="mb-4">
            <div className="text-muted-foreground text-[0.8em] font-semibold tracking-wider uppercase px-2.5 py-1.5">
              {category}
            </div>
            <div className="grid gap-1.5">
              {items.map(renderRow)}
            </div>
          </div>
        ))}
        {chatBrowseHasMore && (
          <div className="px-2.5 pt-1">
            <button
              type="button"
              className="inline-flex h-7 w-full items-center justify-center gap-1.5 rounded-md border border-transparent px-2 text-[0.82em] text-muted-foreground transition-colors hover:border-ring hover:bg-accent hover:text-foreground"
              onClick={() => {
                onPostMessage({
                  type: 'browseChats',
                  query,
                  scope: 'workspace',
                  limit: nextWorkspaceHistoryLimit(chatBrowseLimit),
                });
              }}
            >
              <MoreHorizontal size={13} />
              <span>Show more</span>
            </button>
          </div>
        )}
      </div>
    </div>
  );
}
