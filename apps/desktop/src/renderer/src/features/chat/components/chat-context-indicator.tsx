import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { fetchChatContext } from 'cairnly-runtime-bindings/api';
import { useChatContextUsage } from '@/features/chat/hooks/use-stream-state';
import { useChatSession } from '@/features/chat/providers/chat-session-context';
import { ContextIndicator } from './context-indicator';

export function resolveComposerContextLimit({
  modelContextLength,
  runtimeContextWindow,
}: {
  modelContextLength?: number | null;
  runtimeContextWindow?: number | null;
}): number | null {
  return modelContextLength ?? runtimeContextWindow ?? null;
}

/**
 * The composer's context indicator for the chat it belongs to. It reads the
 * chat's usage from the stream store itself: every agent step reports usage,
 * and passing the figures down through the composer re-rendered all of it
 * each time. Outside a chat (the new-chat page) there is nothing to show.
 */
export function ChatContextIndicator({
  modelContextLength,
  runtimeUrl = null,
  onCompact,
  compactDisabled = false,
}: {
  modelContextLength: number | null;
  runtimeUrl?: string | null;
  onCompact?: () => void;
  compactDisabled?: boolean;
}) {
  const session = useChatSession();
  const { contextTokens, contextWindow, willCompact, totalTokens, inputTokens, cacheReadTokens } = useChatContextUsage(
    session?.workspaceId ?? null,
    session?.chatId ?? null,
  );
  const [open, setOpen] = useState(false);
  // Fetched while the panel is open, again when the ring's figure moves: the
  // runtime records the breakdown with every context update.
  const breakdown = useQuery({
    queryKey: ['chat-context', runtimeUrl, session?.workspaceId, session?.chatId, contextTokens],
    queryFn: () => fetchChatContext(runtimeUrl!, session!.workspaceId, session!.chatId),
    enabled: open && Boolean(runtimeUrl && session),
    placeholderData: (previous) => previous,
  });
  if (contextTokens == null && totalTokens == null) return null;
  return (
    <ContextIndicator
      tokens={contextTokens}
      limit={resolveComposerContextLimit({ modelContextLength, runtimeContextWindow: contextWindow })}
      totalTokens={totalTokens}
      inputTokens={inputTokens}
      cacheReadTokens={cacheReadTokens}
      willCompact={willCompact}
      breakdown={breakdown.data ?? null}
      open={open}
      onOpenChange={setOpen}
      onCompact={onCompact ? () => {
        setOpen(false);
        onCompact();
      } : undefined}
      compactDisabled={compactDisabled}
    />
  );
}
