import React, { memo, useState, useCallback } from 'react';
import { useTranslation } from 'react-i18next';
import type { StructuredMessage } from 'cairnly-runtime-bindings/structured';
import type { StoreLlm } from 'cairnly-runtime-bindings/types';
import type { RuntimeEventMetadata } from 'cairnly-runtime-bindings/types';
import { isScratchRefPart } from 'cairnly-runtime-bindings/scratchpad';
import { cn } from '@/lib/utils';
import { Bubble, BubbleContent } from '@/ui/bubble';
import { useMessageLayout } from '@/features/settings/lib/transcript-preferences';
import { Marker, MarkerContent } from '@/ui/marker';
import { Message, MessageContent, MessageFooter } from '@/ui/message';
import { AssistantMessageBody } from './assistant-message-body';
import { turnOutcome } from './assistant-message-layout';
import { MessageAttachments, UserMessageBody } from './user-message-body';
import { MessageActions } from './message-actions';
import { MessageMeta } from './message-meta';
import { TaskWakeup } from './task-wakeup-info';
import { GoalRoundBubble, GoalRoundDivider } from './goal-transcript-rows';
import { useGoalTranscriptStrings } from '../../hooks/use-goal-transcript-strings';
import { goalDivider, goalRoundEvent } from '../../lib/goal-transcript';
import { isTaskNotification } from '../../lib/task-wakeup';
import { BranchNavigator } from '../branch-navigator';
import { removeStructuredScratchTokens } from '../../scratchpad/reference-rendering';
import { MessageAnnotationSelection } from '../annotation-composer-popover';
import { CoordinatorMessageAssignments } from '@/features/manager/coordinator-assignments';
import { ManagerMessageBody } from '@/features/manager/manager-message-body';
import { managerMessageContent } from '@/features/manager/manager-message-data';

type MessageBubbleProps = {
  workspaceId: string;
  message: StructuredMessage;
  isStreaming: boolean;
  showAssignments?: boolean;
  managementOnly?: boolean;
  isLastMessage?: boolean;
  isTyping?: boolean;
  streamingStatusLabel?: string;
  workDurationMs?: number;
  collapseWorkOnMount?: boolean;
  onWorkCollapseComplete?: (messageId: string) => void;
  onRetry?: (messageId: string, llmId?: string) => void;
  /** Carries a stopped, interrupted or cut-off turn on in its own message. */
  onResume?: (messageId: string) => void;
  onEdit?: (messageId: string, content: string) => void;
  onFork?: (messageId: string) => void;
  onCopy?: (text: string) => void;
  // Variant navigation
  variants?: StructuredMessage[];
  onLoadVariants?: (messageId: string) => void;
  onSwitchVariant?: (messageId: string) => void;
  // For retry model picker
  llms?: StoreLlm[];
  /** Owning chat — needed by AssistantMessageBody for sub-agent task lookups. */
  chatId?: string;
  /** Owning pane — used to focus the sub-agent panel from inline previews. */
  paneId?: string;
  onOpenMcpApp?: (
    resourceUri: string,
    serverAlias: string,
    toolName: string,
    toolOutput?: string,
    isError?: boolean,
    toolArgs?: string,
  ) => void;
  /** Runtime base URL used to fetch owner-authorized Scratchpad thumbnails. */
  runtimeUrl?: string;
  wakeupUpdates?: readonly string[];
};

type Handoff = { messages: number; omitted: number; from: string[] };

function handoffOf(metadata: Record<string, unknown> | undefined): Handoff | null {
  const execution = metadata?.execution as { handoff?: Partial<Handoff> } | undefined;
  const handoff = execution?.handoff;
  if (!handoff || typeof handoff.messages !== 'number') return null;
  return {
    messages: handoff.messages,
    omitted: typeof handoff.omitted === 'number' ? handoff.omitted : 0,
    from: Array.isArray(handoff.from) ? handoff.from.filter((name) => typeof name === 'string') : [],
  };
}

/** Where a chat moved to another agent: what that agent was handed, as T3 Code's "Context handoff" row. */
function HandoffRow({ handoff }: { handoff: Handoff }) {
  const { t } = useTranslation('chat');
  const from = handoff.from.join(', ');
  return (
    <Marker role="status" variant="separator" className="w-full py-1" data-handoff-row>
      <MarkerContent>
        {from
          ? t('handoff_row_from', { count: handoff.messages, from })
          : t('handoff_row', { count: handoff.messages })}
        {handoff.omitted > 0 && ` · ${t('handoff_row_omitted', { count: handoff.omitted })}`}
      </MarkerContent>
    </Marker>
  );
}

export const MessageBubble = memo(function MessageBubble({
  workspaceId,
  message,
  isStreaming,
  showAssignments = false,
  managementOnly = false,
  isLastMessage,
  isTyping,
  streamingStatusLabel,
  workDurationMs,
  collapseWorkOnMount,
  onWorkCollapseComplete,
  onRetry,
  onResume,
  onEdit,
  onFork,
  onCopy,
  variants,
  onLoadVariants,
  onSwitchVariant,
  llms,
  chatId,
  paneId,
  onOpenMcpApp,
  runtimeUrl,
  wakeupUpdates,
}: MessageBubbleProps) {
  const { t } = useTranslation('chat');
  const goalStrings = useGoalTranscriptStrings();
  const isUser = message.role === 'user';
  const isAssistant = message.role === 'assistant';
  const messageLayout = useMessageLayout();

  // Inline editing state
  const [isEditingInline, setIsEditingInline] = useState(false);
  const [inlineEditValue, setInlineEditValue] = useState(message.content ?? '');

  const messageId = message.messageId ?? message.id;

  const handleStartEdit = useCallback(() => {
    setInlineEditValue(message.content ?? '');
    setIsEditingInline(true);
  }, [message.content]);

  const handleCancelEdit = useCallback(() => {
    setIsEditingInline(false);
    setInlineEditValue(message.content ?? '');
  }, [message.content]);

  const handleSaveEdit = useCallback(() => {
    onEdit?.(messageId, inlineEditValue);
    setIsEditingInline(false);
  }, [onEdit, messageId, inlineEditValue]);

  if (isTaskNotification(message)) return null;

  if (message.role === 'status') {
    const runtimeEvent = message.metadata?.runtime_event as RuntimeEventMetadata | undefined;
    if (runtimeEvent?.kind === 'steering_wakeup') {
      return (
        <TaskWakeup event={runtimeEvent} updates={wakeupUpdates}
          label={t('task_monitor_resumed')} ariaLabel={message.content} />
      );
    }
    // A goal round the runtime started: the instruction it was given, as a
    // bubble. The model saw the full goal context; the transcript keeps this.
    const goalRound = goalRoundEvent(message);
    if (goalRound) {
      return <GoalRoundBubble messageId={message.id} event={goalRound} strings={goalStrings} />;
    }
    // Where a round ended: its verdict, or a retry, deferral or failure.
    const divider = goalDivider(message, goalStrings);
    if (divider) return <GoalRoundDivider divider={divider} />;
    return (
      <Marker role="status"
        variant={message.metadata?.kind === 'model_switch' ? 'separator' : undefined}
        className="py-1">
        <MarkerContent>{message.content}</MarkerContent>
      </Marker>
    );
  }

  const variantCount = message.variantCount ?? 1;
  const showBranchNav = !isTyping && variantCount > 1 && onSwitchVariant;
  const showActions = !isTyping && !(isAssistant && isStreaming);
  // Hold the action row's place while a reply streams, so finishing it swaps
  // in the buttons without adding height. Adding the row on the last frame
  // slid the whole reply up by its height just as the turn ended.
  const reserveActions = !isTyping && isAssistant && !!isStreaming;
  const pinActions = !!isLastMessage && !isStreaming;
  const messageContentParts = message.contentParts as Array<Record<string, unknown>> | undefined;
  const scratchRefs = (messageContentParts ?? []).filter(isScratchRefPart);
  const hasAttachments = Boolean(
    scratchRefs.length > 0
    || messageContentParts?.some(
      (part) => part.type === 'image' && typeof part.url === 'string',
    ),
  );
  const visibleContent = removeStructuredScratchTokens(message.content ?? '', scratchRefs);
  const managerProjection = managementOnly && isAssistant
    ? managerMessageContent(message.contentParts, visibleContent, message.error) : null;
  // A turn stopped before it said anything still shows that it stopped.
  const endedEarly = isAssistant
    && !isStreaming
    && turnOutcome(message.finishReason, message.error) !== 'completed';
  const hasNonAttachmentParts = Boolean(messageContentParts?.some(
    (part) => part.type !== 'image' && part.type !== 'scratch_ref',
  ));
  const showMessageBubble = isEditingInline
    || Boolean(visibleContent.trim())
    || hasNonAttachmentParts
    || (isAssistant && Boolean(isTyping))
    || endedEarly;

  // An external agent handed turns it had not seen (the chat changed harness).
  const handoff = handoffOf(message.metadata);
  const align = isUser && messageLayout === 'sides' ? 'end' : 'start';
  // Keep the wrapper mounted while streaming so completion enables
  // selection without rebuilding the reply text.
  const renderAnnotatableText = paneId && chatId
    ? (_content: string, children: React.ReactNode) => (
        <MessageAnnotationSelection disabled={isStreaming} paneId={paneId} target={{ kind: 'message', chatId, messageId, role: 'assistant' }}>
          {children}
        </MessageAnnotationSelection>
      )
    : undefined;

  return (
    <Message
      align={align}
      className="py-1"
      data-message-id={message.id}
      data-message-role={message.role}
    >
      <MessageContent>
        {isAssistant && handoff && <HandoffRow handoff={handoff} />}
        {hasAttachments && (
          <div className={cn(isAssistant ? 'w-full pr-4' : 'max-w-[80%]')}>
            <MessageAttachments
              contentParts={messageContentParts}
              runtimeUrl={runtimeUrl}
              workspaceId={workspaceId}
              chatId={chatId}
            />
          </div>
        )}

        {showMessageBubble && managerProjection ? (
          <ManagerMessageBody
            projection={managerProjection}
            workspaceId={workspaceId} contentParts={message.contentParts} fallbackContent={message.content}
            isStreaming={isStreaming} isTyping={isTyping} streamingStatusLabel={streamingStatusLabel}
            isLastMessage={isLastMessage} workDurationMs={workDurationMs}
            collapseWorkOnMount={collapseWorkOnMount}
            onWorkCollapseComplete={onWorkCollapseComplete ? () => onWorkCollapseComplete(message.id) : undefined}
            messageId={messageId} chatId={chatId} paneId={paneId} onOpenMcpApp={onOpenMcpApp}
            finishReason={message.finishReason} error={message.error}
            onRetry={onRetry ? () => onRetry(messageId) : undefined}
            onResume={onResume ? () => onResume(messageId) : undefined}
            renderAnnotatableText={renderAnnotatableText}
          />
        ) : showMessageBubble && (
          <Bubble
            variant={isAssistant ? 'ghost' : 'tinted'}
            align={align}
            className={cn(isAssistant && 'w-full pt-2 pb-0')}
          >
            <BubbleContent className={cn(isAssistant && 'w-full')}>
              {isUser && message.metadata?.kind === 'steered' && (
                <span data-message-steered className="mb-1 block text-xs text-muted-foreground">
                  {t('message_steered')}
                </span>
              )}
              {isAssistant ? (
                <div className="w-full pr-4">
                  <AssistantMessageBody
                    workspaceId={workspaceId}
                    contentParts={message.contentParts}
                    fallbackContent={message.content}
                    isStreaming={isStreaming}
                    isTyping={isTyping}
                    streamingStatusLabel={streamingStatusLabel}
                    isLastMessage={isLastMessage}
                    workDurationMs={workDurationMs}
                    collapseWorkOnMount={collapseWorkOnMount}
                    onWorkCollapseComplete={
                      onWorkCollapseComplete
                        ? () => onWorkCollapseComplete(message.id)
                        : undefined
                    }
                    messageId={messageId}
                    chatId={chatId}
                    paneId={paneId}
                    onOpenMcpApp={onOpenMcpApp}
                    finishReason={message.finishReason}
                    error={message.error}
                    onRetry={onRetry ? () => onRetry(messageId) : undefined}
                    onResume={onResume ? () => onResume(messageId) : undefined}
                    renderAnnotatableText={renderAnnotatableText}
                  />
                </div>
              ) : (
                !isEditingInline && paneId && chatId ? (
                  <MessageAnnotationSelection
                    paneId={paneId}
                    target={{
                      kind: 'message',
                      chatId,
                      messageId,
                      role: 'user',
                    }}
                  >
                    <UserMessageBody
                      content={message.content}
                      contentParts={messageContentParts}
                      runtimeUrl={runtimeUrl}
                      isEditingInline={isEditingInline}
                      inlineEditValue={inlineEditValue}
                      onInlineEditChange={setInlineEditValue}
                      onCancelEdit={handleCancelEdit}
                      onSaveEdit={handleSaveEdit}
                    />
                  </MessageAnnotationSelection>
                ) : (
                  <UserMessageBody
                    content={message.content}
                    contentParts={messageContentParts}
                    runtimeUrl={runtimeUrl}
                    isEditingInline={isEditingInline}
                    inlineEditValue={inlineEditValue}
                    onInlineEditChange={setInlineEditValue}
                    onCancelEdit={handleCancelEdit}
                    onSaveEdit={handleSaveEdit}
                  />
                )
              )}
            </BubbleContent>
          </Bubble>
        )}

        {showAssignments && isAssistant && !isStreaming && (
          <CoordinatorMessageAssignments message={message} runtimeUrl={runtimeUrl} latest={isLastMessage} />
        )}

        {(showBranchNav || showActions || reserveActions) && (
          <MessageFooter className="px-0">
            {showBranchNav && (
              <BranchNavigator
                variantCount={variantCount}
                variants={variants}
                currentMessageId={messageId}
                currentVariantPosition={message.variantPosition}
                onLoadVariants={onLoadVariants}
                onSwitchVariant={onSwitchVariant!}
              />
            )}

            {/* Actions + timestamp reveal on row hover. The last completed
                message stays visible so retry/edit affordances remain nearby. */}
            {showActions && (
              <div
                className={cn(
                  'flex items-center gap-2 opacity-0 pointer-events-none transition-opacity duration-100',
                  'group-hover/message:opacity-100 group-hover/message:pointer-events-auto',
                  'focus-within:opacity-100 focus-within:pointer-events-auto',
                  isAssistant && '-mt-1.5',
                  pinActions && 'opacity-100! pointer-events-auto!',
                )}
              >
                <MessageActions
                  isAssistant={isAssistant}
                  message={message}
                  textContent={managerProjection?.text ?? message.content}
                  chatId={chatId}
                  workspaceId={workspaceId}
                  runtimeUrl={runtimeUrl}
                  onCopy={onCopy}
                  onStartEdit={isUser && onEdit ? handleStartEdit : undefined}
                  onFork={onFork}
                />

                <MessageMeta createdAt={message.createdAt} />
              </div>
            )}
            {reserveActions && (
              <div aria-hidden className="h-6 -mt-1.5" data-message-actions-placeholder="" />
            )}
          </MessageFooter>
        )}
      </MessageContent>
    </Message>
  );
});
