import { useEffect, useRef, type ComponentProps } from 'react';
import { useTranslation } from 'react-i18next';
import { ChevronDown } from 'lucide-react';
import { Bubble, BubbleContent } from '@/ui/bubble';
import { Button } from '@/ui/button';
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from '@/ui/collapsible';
import { AssistantMessageBody, TurnOutcomeNotice } from '@/features/chat/components/message-bubble/assistant-message-body';
import { turnOutcome } from '@/features/chat/components/message-bubble/assistant-message-layout';
import { MarkdownResponse } from '@/features/chat/components/message-bubble/markdown-response';
import { StreamingStatus } from '@/features/chat/components/message-bubble/streaming-status';
import { managerMessageContent } from './manager-message-data';

export function ManagerMessageBody(props: ComponentProps<typeof AssistantMessageBody> & {
  projection: ReturnType<typeof managerMessageContent>;
}) {
  const { t } = useTranslation('chat');
  const { projection, isStreaming, isTyping, renderAnnotatableText, streamingStatusLabel } = props;
  const outcome = turnOutcome(props.finishReason, props.error);
  const reported = useRef(false);
  useEffect(() => {
    if (isStreaming) reported.current = false;
    else if (props.collapseWorkOnMount && !reported.current) {
      reported.current = true;
      props.onWorkCollapseComplete?.();
    }
  }, [isStreaming, props.collapseWorkOnMount, props.onWorkCollapseComplete]);
  return <div className="flex w-full flex-col gap-2" data-manager-conversation>
    {projection.messages.map(message => <Bubble key={message.id} variant="muted" align="start"
      data-manager-user-message={message.id}>
      <BubbleContent className="cairnly-assistant-prose">
        {renderAnnotatableText
          ? renderAnnotatableText(message.content, <MarkdownResponse isStreaming={isStreaming}>{message.content}</MarkdownResponse>)
          : <MarkdownResponse isStreaming={isStreaming}>{message.content}</MarkdownResponse>}
      </BubbleContent>
    </Bubble>)}
    {isStreaming && (isTyping || !projection.messages.length || streamingStatusLabel) && (
      <StreamingStatus label={streamingStatusLabel ?? t('thinking')} />
    )}
    {projection.workParts.length > 0 && <Collapsible className="w-full" data-manager-work>
      <CollapsibleTrigger render={<Button variant="ghost" size="xs" className="group text-muted-foreground" />}>
        {t('manager_work_details')}
        <ChevronDown data-icon="inline-end" className="group-aria-expanded:rotate-180" aria-hidden />
      </CollapsibleTrigger>
      <CollapsibleContent className="pt-2">
        <AssistantMessageBody {...props} contentParts={projection.workParts} fallbackContent=""
          isTyping={false} streamingStatusLabel={undefined} collapseCompletedWork={false}
          collapseWorkOnMount={false} onWorkCollapseComplete={undefined}
          finishReason={undefined} error={undefined} />
      </CollapsibleContent>
    </Collapsible>}
    {!isStreaming && outcome !== 'completed' && <TurnOutcomeNotice
      workspaceId={props.workspaceId} chatId={props.chatId ?? null} outcome={outcome}
      error={props.error ?? null} isLatest={Boolean(props.isLastMessage)}
      onRetry={props.isLastMessage ? props.onRetry : undefined}
      onResume={props.isLastMessage ? props.onResume : undefined} />}
  </div>;
}
