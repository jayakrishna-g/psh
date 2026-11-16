import { memo } from 'react';
import { useTranslation } from 'react-i18next';
import type { TFunction } from 'i18next';
import { Loader2 } from 'lucide-react';
import { cn } from '@/lib/utils';
import type { ChatNotificationCategory } from '../notification-ui-state';

/** Localized label for a chat attention category (sidebar namespace). */
export function chatNotificationLabel(t: TFunction, category: ChatNotificationCategory): string {
  switch (category) {
    case 'approval.required':
      return t('sidebar:approval_needed');
    case 'question.pending':
      return t('sidebar:question_pending');
    case 'streaming':
      return t('sidebar:streaming');
    case 'plan.ready':
      return t('sidebar:plan_ready');
    case 'turn.completed':
      return t('sidebar:turn_completed');
  }
}

/** Dot color for each category; streaming draws a spinner instead. */
export function chatNotificationTone(category: ChatNotificationCategory): string {
  switch (category) {
    case 'approval.required':
    case 'question.pending':
    case 'plan.ready':
      return 'bg-warning';
    case 'streaming':
      return 'bg-primary';
    case 'turn.completed':
      return 'bg-success';
  }
}

type ChatAttentionIndicatorProps = {
  category: ChatNotificationCategory;
  className?: string;
  /** Hide from assistive tech when a neighbouring label already says it. */
  decorative?: boolean;
};

/**
 * The one visual vocabulary for chat state: a warning dot when the agent is
 * waiting on you, green for an unseen reply, and a spinner while it works.
 * Used by sidebar rows, chat tabs, hover cards and the new-chat inbox.
 */
export const ChatAttentionIndicator = memo(function ChatAttentionIndicator({
  category,
  className,
  decorative = false,
}: ChatAttentionIndicatorProps) {
  const { t } = useTranslation('sidebar');
  const label = chatNotificationLabel(t, category);
  return (
    <span
      role={decorative ? undefined : 'img'}
      aria-hidden={decorative || undefined}
      aria-label={decorative ? undefined : label}
      title={label}
      data-chat-attention={category}
      className={cn('flex h-3 w-3 shrink-0 items-center justify-center', className)}
    >
      {category === 'streaming' ? (
        <Loader2 aria-hidden className="h-3 w-3 animate-spin text-primary" />
      ) : (
        <span aria-hidden className={cn('h-1.5 w-1.5 rounded-full', chatNotificationTone(category))} />
      )}
    </span>
  );
});
