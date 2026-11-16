import { EmptyState } from '@/ui/empty-state';
import { Badge } from '@/ui/badge';
import React, { useMemo } from 'react';
import { useTranslation } from 'react-i18next';
import { ClipboardListIcon } from 'lucide-react';
import { usePlanActions } from '@/features/chat/hooks/use-plan-actions';
import { MessageAnnotationSelection } from './annotation-composer-popover';
import { MarkdownResponse } from './message-bubble/markdown-response';

type PlanPanelProps = {
  workspaceId: string;
  chatId: string;
  paneId?: string;
};

/**
 * Read-only side-panel view of the current chat plan. Shows the most
 * recent `role: 'plan'` message body in full. Plan acceptance actions live
 * in the inline pill above the composer, while modification requests use
 * the regular composer. This panel is intentionally action-free so it
 * can be left open for reference while older plans scroll out of view.
 */
export function PlanPanel({ workspaceId, chatId, paneId }: PlanPanelProps) {
  const { t } = useTranslation('chat');
  const { latestPlan, isActive } = usePlanActions(workspaceId, chatId);

  const slug = latestPlan?.plan?.slug ?? '';
  const name = latestPlan?.plan?.name || slug || t('plan');

  // The agent often writes `# Plan Title` (sometimes twice) as the first
  // line(s) of the plan markdown. Our panel header already shows the title,
  // so strip leading H1 blocks from the body to avoid the duplicate render.
  const planContent = latestPlan?.content;
  const bodyContent = useMemo(() => {
    if (!planContent) return '';
    const lines = planContent.split('\n');
    let i = 0;
    while (i < lines.length) {
      const trimmed = lines[i].trim();
      if (trimmed === '' || trimmed.startsWith('# ')) {
        i++;
        continue;
      }
      break;
    }
    return lines.slice(i).join('\n');
  }, [planContent]);

  if (!latestPlan) {
    return (
      <EmptyState icon={ClipboardListIcon} title={t('no_plan_yet')} />
    );
  }

  return (
    <div className="flex h-full min-h-0 flex-col bg-background">
      <div className="workbench-content-header">
        <div className="flex min-w-0 items-baseline gap-2">
          <span className="truncate text-sm font-medium">{name}</span>
          {isActive && (
            <Badge variant="secondary">
              {t('active')}
            </Badge>
          )}
        </div>
      </div>

      <div className="flex-1 min-h-0 overflow-y-auto px-3 pb-10 pt-3 text-sm leading-relaxed">
        {paneId ? (
          <MessageAnnotationSelection
            paneId={paneId}
            target={{
              kind: 'message',
              chatId,
              messageId: latestPlan.messageId ?? latestPlan.id,
              role: 'plan',
            }}
          >
            <MarkdownResponse>{bodyContent}</MarkdownResponse>
          </MessageAnnotationSelection>
        ) : (
          <MarkdownResponse>{bodyContent}</MarkdownResponse>
        )}
      </div>
    </div>
  );
}
