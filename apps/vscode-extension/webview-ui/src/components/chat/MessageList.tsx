import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { ChevronDown } from 'lucide-react';
import { useVirtualizer, type VirtualItem, type Virtualizer } from '@tanstack/react-virtual';
import {
  builtInRuntimeModeOptions,
} from 'cairnly-runtime-bindings/composer-modes';
import { sanitizeRuntimeDisplayText } from 'cairnly-runtime-bindings/transcript';

import type { SidebarViewState } from '../../../../shared/protocol';
import type { StructuredMessage } from 'cairnly-runtime-bindings/structured';
import { cn } from '@/lib/utils';
import { Button } from '@/components/ui/button';
import { ChatMessage } from './ChatMessage';
import { PulseDots } from './PulseDots';
import { MessageTimelineRail } from './MessageTimelineRail';
import { buildMessageTimelineEntries, type MessageTimelineEntry } from './timelineRail';
import type { RuntimePanelTab } from '../../runtimePanel';

const STARTER_PROMPTS = [
  'Summarize this workspace and point out the most important files.',
  'Find the likely bug in the current code path and explain it simply.',
  'Propose a clean refactor plan for this feature.',
  'Write tests for the code I am working on.',
];

const BUILT_IN_MODE_OPTIONS = builtInRuntimeModeOptions();
const BUILT_IN_MODE_IDS: ReadonlySet<string> = new Set(
  BUILT_IN_MODE_OPTIONS.map((option) => option.id),
);

function modeLabel(value: string): string {
  return sanitizeRuntimeDisplayText(value);
}

function shouldPreserveStreamingArray(
  previous: readonly StructuredMessage[] | null,
  next: readonly StructuredMessage[],
  streamingMessageId: string | null,
): previous is readonly StructuredMessage[] {
  if (!previous || !streamingMessageId || previous.length !== next.length) return false;
  for (let index = 0; index < next.length; index += 1) {
    const oldMessage = previous[index];
    const newMessage = next[index];
    if (oldMessage === newMessage) continue;
    if (oldMessage.id !== newMessage.id) return false;
    if (newMessage.id !== streamingMessageId) return false;
  }
  return true;
}

function useStableStreamingMessages(
  messages: readonly StructuredMessage[],
  streamingMessageId: string | null,
  cacheKey: string | null,
): {
  messages: readonly StructuredMessage[];
  liveStreamingMessage: StructuredMessage | null;
} {
  const stableRef = useRef<readonly StructuredMessage[] | null>(null);
  const stableKeyRef = useRef<string | null>(null);
  const stableMessages = useMemo(() => {
    if (stableKeyRef.current !== cacheKey) {
      stableKeyRef.current = cacheKey;
      stableRef.current = null;
    }
    const previous = stableRef.current;
    if (shouldPreserveStreamingArray(previous, messages, streamingMessageId)) {
      return previous;
    }
    stableRef.current = messages;
    return messages;
  }, [cacheKey, messages, streamingMessageId]);
  const liveStreamingMessage = useMemo(
    () => streamingMessageId ? messages.find((message) => message.id === streamingMessageId) ?? null : null,
    [messages, streamingMessageId],
  );
  return { messages: stableMessages, liveStreamingMessage };
}

type MeasuredMessageRowProps = {
  virtualItem: VirtualItem;
  virtualizer: Virtualizer<HTMLDivElement, Element>;
  message: StructuredMessage;
  isStreaming: boolean;
  alwaysShowActions: boolean;
  variants?: StructuredMessage[];
  subAgentTasks: SidebarViewState['subAgentTasks'];
  serviceOptions: Array<{ id: string; label: string }>;
  onLoadVariants: MessageListProps['onLoadVariants'];
  onSelectVariant: MessageListProps['onSelectVariant'];
  onRetryMessage: MessageListProps['onRetryMessage'];
  onEditMessage: MessageListProps['onEditMessage'];
  onForkMessage: MessageListProps['onForkMessage'];
  onOpenMcpApp: MessageListProps['onOpenMcpApp'];
  onOpenRuntimePanel: MessageListProps['onOpenRuntimePanel'];
  onRuntimeCommand: MessageListProps['onRuntimeCommand'];
  onRespondToElicitation: MessageListProps['onRespondToElicitation'];
};

function MeasuredMessageRow({
  virtualItem,
  virtualizer,
  message,
  isStreaming,
  alwaysShowActions,
  variants,
  subAgentTasks,
  serviceOptions,
  onLoadVariants,
  onSelectVariant,
  onRetryMessage,
  onEditMessage,
  onForkMessage,
  onOpenMcpApp,
  onOpenRuntimePanel,
  onRuntimeCommand,
  onRespondToElicitation,
}: MeasuredMessageRowProps) {
  const rowRef = useRef<HTMLDivElement | null>(null);
  const setRowRef = useCallback((node: HTMLDivElement | null) => {
    rowRef.current = node;
    if (node) {
      virtualizer.measureElement(node);
    }
  }, [virtualizer]);

  useLayoutEffect(() => {
    const node = rowRef.current;
    if (!node) return;
    const frame = window.requestAnimationFrame(() => {
      virtualizer.measureElement(node);
    });
    return () => window.cancelAnimationFrame(frame);
  }, [message, isStreaming, virtualizer]);

  return (
    <div
      ref={setRowRef}
      className="group/msg absolute left-0 top-0 w-full py-1"
      data-index={virtualItem.index}
      data-role={message.role}
      data-message-index={virtualItem.index}
      data-message-id={message.messageId ?? message.id}
      style={{ transform: `translateY(${virtualItem.start}px)` }}
    >
      <ChatMessage
        message={message}
        isStreaming={isStreaming}
        alwaysShowActions={alwaysShowActions}
        variants={variants}
        subAgentTasks={subAgentTasks}
        serviceOptions={serviceOptions}
        onLoadVariants={onLoadVariants}
        onSelectVariant={onSelectVariant}
        onRetry={onRetryMessage}
        onEdit={onEditMessage}
        onFork={onForkMessage}
        onOpenMcpApp={onOpenMcpApp}
        onOpenRuntimePanel={onOpenRuntimePanel}
        onRuntimeCommand={onRuntimeCommand}
        onRespondToElicitation={onRespondToElicitation}
      />
    </div>
  );
}

type MessageListProps = {
  view: SidebarViewState;
  isNewChatMode?: boolean;
  onSuggestionSelect: (prompt: string) => void;
  onRetryMessage: (messageId: string, service?: string | null) => void;
  onEditMessage: (messageId: string, content: string, service?: string | null) => void;
  onForkMessage: (messageId: string) => void;
  onLoadVariants: (messageId: string) => void;
  onSelectVariant: (messageId: string) => void;
  onOpenMcpApp: (resourceUri: string, serverAlias: string) => void;
  onOpenRuntimePanel: (tab: RuntimePanelTab) => void;
  onRuntimeCommand: (prompt: string) => void;
  onRespondToElicitation: (
    elicitationId: string,
    action: 'accept' | 'decline' | 'cancel',
    content?: Record<string, unknown>,
  ) => void;
};

export function MessageList({
  view,
  isNewChatMode = false,
  onSuggestionSelect,
  onRetryMessage,
  onEditMessage,
  onForkMessage,
  onLoadVariants,
  onSelectVariant,
  onOpenMcpApp,
  onOpenRuntimePanel,
  onRuntimeCommand,
  onRespondToElicitation,
}: MessageListProps) {
  const scrollRef = useRef<HTMLDivElement>(null);
  const stickToBottomRef = useRef(true);
  const [showScrollButton, setShowScrollButton] = useState(false);
  const conversationStarted = useMemo(
    () => view.messages.some((m) => m.role === 'user' || m.role === 'assistant'),
    [view.messages],
  );
  const activeChatIsStreaming = view.streamingChatIds.includes(view.activeChatId ?? '');
  const fallbackStreamingMessageId = useMemo(() => {
    if (!activeChatIsStreaming || view.streamingMessageId) return null;
    for (let index = view.messages.length - 1; index >= 0; index -= 1) {
      const message = view.messages[index];
      if (message.role === 'assistant') return message.id;
    }
    return null;
  }, [activeChatIsStreaming, view.messages, view.streamingMessageId]);
  const activeStreamingMessageId = view.streamingMessageId ?? fallbackStreamingMessageId;
  const { messages, liveStreamingMessage } = useStableStreamingMessages(
    view.messages,
    activeStreamingMessageId,
    view.activeChatId ?? view.chat?.chat_id ?? null,
  );
  const rowVirtualizer = useVirtualizer({
    count: conversationStarted ? messages.length : 0,
    getScrollElement: () => scrollRef.current,
    getItemKey: (index) => messages[index]?.id ?? messages[index]?.messageId ?? index,
    estimateSize: () => 160,
    overscan: 8,
    // Keep cached row heights exact while streaming/thinking/tool blocks grow.
    // The default integer offsetHeight can drift by sub-pixels, which makes the
    // next absolute row translate too early and briefly overlap the row above.
    measureElement: (element) => element.getBoundingClientRect().height,
    anchorTo: 'end',
    followOnAppend: true,
    scrollEndThreshold: 80,
    useAnimationFrameWithResizeObserver: true,
  });
  const virtualItems = rowVirtualizer.getVirtualItems();

  const scrollToBottom = useCallback(() => {
    if (messages.length > 0) {
      rowVirtualizer.scrollToIndex(messages.length - 1, { align: 'end', behavior: 'smooth' });
      return;
    }
    scrollRef.current?.scrollTo({ top: 0, behavior: 'smooth' });
  }, [messages.length, rowVirtualizer]);
  const serviceOptions = useMemo(
    () => [
      ...BUILT_IN_MODE_OPTIONS,
      ...view.models
        .filter((model) => model.id !== 'auto' && !BUILT_IN_MODE_IDS.has(model.id))
        .map((model) => ({
          id: model.id,
          label: modeLabel(model.name || model.id),
        })),
    ],
    [view.models],
  );

  const timelineEntries = useMemo(
    () => buildMessageTimelineEntries(messages),
    [messages],
  );
  const activeTimelineMessageIndex = useMemo(() => {
    if (timelineEntries.length === 0) return null;
    const firstVisibleIndex = virtualItems[0]?.index;
    if (firstVisibleIndex == null) return timelineEntries[0]?.messageIndex ?? null;
    let activeIndex = timelineEntries[0]?.messageIndex ?? null;
    for (const entry of timelineEntries) {
      if (entry.messageIndex <= firstVisibleIndex) {
        activeIndex = entry.messageIndex;
        continue;
      }
      break;
    }
    return activeIndex;
  }, [timelineEntries, virtualItems]);
  const showEmptyState = (isNewChatMode || (!conversationStarted && view.runtimeStatus === 'ready'));
  const isLoading = !isNewChatMode && view.runtimeStatus === 'starting';
  const lastActionableMessageId = useMemo(() => {
    const actionable = messages.filter((message) => message.role === 'user' || message.role === 'assistant');
    return actionable.length > 0 ? actionable[actionable.length - 1].id : null;
  }, [messages, view.subAgentTasks]);

  const scrollToTimelineEntry = useCallback((entry: MessageTimelineEntry) => {
    stickToBottomRef.current = false;
    rowVirtualizer.scrollToIndex(entry.messageIndex, { align: 'start', behavior: 'smooth' });
  }, [rowVirtualizer]);

  const settledChatIdRef = useRef<string | null>(null);
  useLayoutEffect(() => {
    if (messages.length === 0) return;
    const chatKey = view.activeChatId ?? view.chat?.chat_id ?? null;
    if (settledChatIdRef.current === chatKey) return;

    let cancelled = false;
    let frameId: number | null = null;
    let attempts = 0;
    const maxAttempts = 8;
    const attemptScrollToEnd = () => {
      if (cancelled) return;
      attempts += 1;
      const node = scrollRef.current;
      if (!node || node.clientHeight <= 0) {
        if (attempts < maxAttempts) {
          frameId = window.requestAnimationFrame(attemptScrollToEnd);
        }
        return;
      }

      rowVirtualizer.measure();
      rowVirtualizer.scrollToIndex(messages.length - 1, { align: 'end' });
      frameId = window.requestAnimationFrame(() => {
        if (cancelled) return;
        if (rowVirtualizer.isAtEnd() || attempts >= maxAttempts) {
          settledChatIdRef.current = chatKey;
          return;
        }
        attemptScrollToEnd();
      });
    };

    frameId = window.requestAnimationFrame(attemptScrollToEnd);
    return () => {
      cancelled = true;
      if (frameId != null) window.cancelAnimationFrame(frameId);
    };
  }, [messages.length, rowVirtualizer, view.activeChatId, view.chat?.chat_id]);

  return (
    <section className="h-full overflow-hidden bg-transparent" style={{ position: 'relative' }}>
      <MessageTimelineRail
        entries={timelineEntries}
        activeMessageIndex={activeTimelineMessageIndex}
        onJump={scrollToTimelineEntry}
      />
      <div
        ref={scrollRef}
        className="h-full overflow-y-auto overscroll-contain"
        onScroll={(event) => {
          const node = event.currentTarget;
          const atBottom = node.scrollTop + node.clientHeight >= node.scrollHeight - 64;
          stickToBottomRef.current = atBottom;
          setShowScrollButton(!atBottom && conversationStarted);
        }}
      >
        <div
          className={cn(
            'w-full max-w-[840px] mx-auto px-1 pt-2 pb-4',
            timelineEntries.length > 0 && 'sm:pl-7',
            (showEmptyState || isLoading) && 'flex min-h-full flex-col justify-center',
          )}
        >
          {isLoading ? (
            <div className="flex justify-center">
              <PulseDots label="Connecting" />
            </div>
          ) : showEmptyState ? (
            <section className="w-full max-w-[620px] mx-auto py-3 grid gap-3.5 justify-items-center">
              <div>
                <h2 className="m-0 text-xl leading-tight text-center">How can I help with this workspace?</h2>
                <p className="mt-1.5 mb-0 text-muted-foreground leading-normal text-center">Ask for code changes, debugging help, architectural guidance, or start with one of these.</p>
              </div>
              <div className="flex flex-wrap justify-center gap-2">
                {STARTER_PROMPTS.map((prompt) => (
                  <Button
                    key={prompt}
                    type="button"
                    variant="outline"
                    className="h-auto max-w-[320px] px-2.5 py-1.5 rounded-full text-[0.85em] leading-snug text-muted-foreground hover:text-foreground hover:border-ring"
                    onClick={() => onSuggestionSelect(prompt)}
                  >
                    {prompt}
                  </Button>
                ))}
              </div>
            </section>
          ) : (
            <>
              <div className="relative w-full" style={{ height: `${rowVirtualizer.getTotalSize()}px` }}>
                {virtualItems.map((virtualItem) => {
                  const baseMessage = messages[virtualItem.index];
                  if (!baseMessage) return null;
                  const message = baseMessage.id === activeStreamingMessageId && liveStreamingMessage?.id === baseMessage.id
                    ? liveStreamingMessage
                    : baseMessage;
                  const isStreaming = message.id === activeStreamingMessageId;
                  return (
                    <MeasuredMessageRow
                      key={virtualItem.key}
                      virtualItem={virtualItem}
                      virtualizer={rowVirtualizer}
                      message={message}
                      isStreaming={isStreaming}
                      alwaysShowActions={message.id === lastActionableMessageId}
                      variants={view.variantsByMessageId[message.messageId ?? message.id]}
                      subAgentTasks={view.subAgentTasks}
                      serviceOptions={serviceOptions}
                      onLoadVariants={onLoadVariants}
                      onSelectVariant={onSelectVariant}
                      onRetryMessage={onRetryMessage}
                      onEditMessage={onEditMessage}
                      onForkMessage={onForkMessage}
                      onOpenMcpApp={onOpenMcpApp}
                      onOpenRuntimePanel={onOpenRuntimePanel}
                      onRuntimeCommand={onRuntimeCommand}
                      onRespondToElicitation={onRespondToElicitation}
                    />
                  );
                })}
              </div>
            </>
          )}
        </div>
      </div>
      {showScrollButton && (
        <button
          type="button"
          className="absolute bottom-2 left-1/2 -translate-x-1/2 z-[5] flex items-center justify-center w-8 h-8 border border-border rounded-full bg-background text-muted-foreground shadow-md cursor-pointer hover:text-foreground hover:border-ring animate-in fade-in slide-in-from-bottom-2 transition-colors"
          onClick={scrollToBottom}
          aria-label="Scroll to bottom"
        >
          <ChevronDown size={16} />
        </button>
      )}
    </section>
  );
}
