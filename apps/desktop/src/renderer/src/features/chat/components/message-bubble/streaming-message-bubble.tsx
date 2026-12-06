import React, { memo, useMemo } from 'react';
import type { StructuredMessage } from 'cairnly-runtime-bindings/structured';
import type { StoreLlm } from 'cairnly-runtime-bindings/types';
import { useExecutingToolCallIds, useStreamingContent } from '@/features/chat/hooks/use-stream-state';
import { MessageBubble } from './message-bubble';
import { NO_TOOL_REVIEWS, ToolReviewContext, toolCallsUnderReview } from './tool-ui/tool-review';
import { networkWaitingLabel, useNetworkOnline } from '../../hooks/use-network-online';
import { useConversationVisible } from '@/chat-dock/conversation-visibility';

/**
 * Stable wrapper for live and completed assistant messages. Subscribes to the
 * keyed streaming-content cache so per-RAF text/tool/reasoning deltas only
 * re-render *this* bubble — not the whole transcript, virtualizer, or global
 * chat store. Keeping this wrapper mounted at completion preserves open
 * tool details, terminal state, and the Markdown DOM the reader is watching.
 *
 * `fallback` is the row from the (now stable-shape) messages array. When
 * the streaming snapshot matches `fallback.id`, we merge its live `content`
 * and `contentParts` into the fallback. If the snapshot is missing (e.g.
 * between commit and the next event), we render the fallback as-is.
 *
 * `isTyping` is derived from the *merged* snapshot, not the stale fallback
 * — so the typing indicator disappears on the first delta, not on the
 * next list-shape change.
 *
 * Auto-review progress is shown on the tool row being reviewed (see
 * `tool-ui/tool-review.ts`), never as a line of its own that pops in and
 * out beneath the reply.
 */
type StreamingMessageBubbleProps = {
  workspaceId: string;
  chatId: string;
  fallback: StructuredMessage;
  isStreaming?: boolean;
  workDurationMs?: number;
  collapseWorkOnMount?: boolean;
  onWorkCollapseComplete?: (messageId: string) => void;
  isLastMessage?: boolean;
  showAssignments?: boolean;
  managementOnly?: boolean;
  onRetry?: (messageId: string, llmId?: string) => void;
  onResume?: (messageId: string) => void;
  onEdit?: (messageId: string, content: string) => void;
  onFork?: (messageId: string) => void;
  onCopy?: (text: string) => void;
  variants?: StructuredMessage[];
  onLoadVariants?: (messageId: string) => void;
  onSwitchVariant?: (messageId: string) => void;
  llms?: StoreLlm[];
  runtimeUrl?: string;
  paneId?: string;
  onOpenMcpApp?: (
    resourceUri: string,
    serverAlias: string,
    toolName: string,
    toolOutput?: string,
    isError?: boolean,
    toolArgs?: string,
  ) => void;
};

export const StreamingMessageBubble = memo(function StreamingMessageBubble({
  workspaceId,
  chatId,
  fallback,
  isStreaming = true,
  workDurationMs,
  collapseWorkOnMount,
  onWorkCollapseComplete,
  isLastMessage,
  showAssignments,
  managementOnly,
  onRetry,
  onResume,
  onEdit,
  onFork,
  onCopy,
  variants,
  onLoadVariants,
  onSwitchVariant,
  llms,
  runtimeUrl,
  paneId,
  onOpenMcpApp,
}: StreamingMessageBubbleProps) {
  const visible = useConversationVisible();
  const snapshot = useStreamingContent(workspaceId, chatId, visible && isStreaming);
  const executing = useExecutingToolCallIds(isStreaming ? workspaceId : null, isStreaming ? chatId : null);
  const online = useNetworkOnline();

  // Merge the live snapshot into the fallback row when ids match. If the
  // snapshot drifted (e.g. pendingId → realId already swapped on the array
  // but the snapshot hasn't caught up for one frame), render the fallback.
  const merged: StructuredMessage =
    isStreaming && snapshot && snapshot.id === fallback.id
      ? {
          ...fallback,
          content: snapshot.content,
          contentParts: snapshot.contentParts,
        }
      : fallback;

  const isEmpty =
    (merged.content?.trim().length ?? 0) === 0 &&
    merged.contentParts.length === 0;

  // Keyed by the reviewed ids, so the context changes when a review starts
  // or ends — not on every streamed delta.
  const reviewed = isStreaming && snapshot?.id === fallback.id
    ? toolCallsUnderReview(merged.contentParts, snapshot.activeAutoReviews ?? {}, executing)
    : null;
  const reviewedKey = reviewed ? [...reviewed].join('\u001f') : '';
  const underReview = useMemo(
    () => (reviewedKey ? new Set(reviewedKey.split('\u001f')) : NO_TOOL_REVIEWS),
    [reviewedKey],
  );
  // Retry status is user-blocking and wins. General runtime progress only
  // replaces the pre-first-content placeholder; it must not linger beneath
  // actual assistant output.
  const switching = isStreaming && snapshot?.id === fallback.id && snapshot.llmRetryStatus?.switchingModel
    ? snapshot.llmRetryStatus : null;
  const streamingStatusLabel = networkWaitingLabel(online, isStreaming) ?? (isStreaming && !switching && snapshot && snapshot.id === fallback.id
    ? snapshot.llmRetryStatus?.messages.join('\n')
      ?? (isEmpty ? snapshot.runtimeStatusMessage ?? undefined : undefined)
    : undefined);

  return (
    <ToolReviewContext.Provider value={underReview}>
    <MessageBubble
      workspaceId={workspaceId}
      message={merged}
      isStreaming={isStreaming}
      workDurationMs={workDurationMs}
      collapseWorkOnMount={collapseWorkOnMount}
      onWorkCollapseComplete={onWorkCollapseComplete}
      isLastMessage={isLastMessage}
      showAssignments={showAssignments}
      managementOnly={managementOnly}
      isTyping={isStreaming && isEmpty}
      streamingStatusLabel={streamingStatusLabel}
      onRetry={onRetry}
      onResume={onResume}
      onEdit={onEdit}
      onFork={onFork}
      onCopy={onCopy}
      variants={variants}
      onLoadVariants={onLoadVariants}
      onSwitchVariant={onSwitchVariant}
      llms={llms}
      chatId={chatId}
      runtimeUrl={runtimeUrl}
      paneId={paneId}
      onOpenMcpApp={onOpenMcpApp}
    />
    </ToolReviewContext.Provider>
  );
});
