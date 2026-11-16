import { memo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from '@/ui/collapsible';
import { cn } from '@/lib/utils';
import { MarkdownResponse } from './markdown-response';
import { ToolRow } from './tool-ui/tool-row';

type ReasoningBlockProps = {
  content: string;
  isStreaming?: boolean;
  defaultOpen?: boolean;
  /** The thought sits inside a card (a subagent's transcript): set at that card's size. */
  compact?: boolean;
};

/**
 * Inline collapsible "thinking" block. Renders in its original position
 * within the assistant message so reasoning interleaves naturally with text.
 *
 * Shares `ToolRow` with tool calls — icon, muted label that shimmers while
 * the model is thinking, chevron on hover. The thought text opens beside a quiet
 * rule and scrolls on its own so a long chain of thought never pushes the
 * answer off screen.
 */
export const ReasoningBlock = memo(function ReasoningBlock({
  content,
  isStreaming = false,
  defaultOpen = false,
  compact = false,
}: ReasoningBlockProps) {
  const { t } = useTranslation('chat');
  const [open, setOpen] = useState(defaultOpen);

  if (!content.trim()) return null;

  return (
    <Collapsible open={open} onOpenChange={setOpen}>
      <CollapsibleTrigger
        render={
          <ToolRow
            kind="reasoning"
            verb={isStreaming ? t('thinking') : t('thought_process')}
            inFlight={isStreaming}
          />
        }
      />
      <CollapsibleContent className="pb-1.5 pl-5 pt-0.5 text-xs text-muted-foreground/70">
        <div className="max-h-80 overflow-y-auto border-l border-border/70 pl-3">
          <MarkdownResponse className={cn('text-muted-foreground/70', compact && 'typeset-compact')} isStreaming={isStreaming}>
            {content}
          </MarkdownResponse>
        </div>
      </CollapsibleContent>
    </Collapsible>
  );
});
