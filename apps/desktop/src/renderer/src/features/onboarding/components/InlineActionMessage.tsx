import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { CheckIcon, CircleAlertIcon } from 'lucide-react';
import { cn } from '@/lib/utils';
import type { ActionMessage } from '../types';
import { localizeOnboardingMessage } from '../lib/localize-onboarding';

type InlineActionMessageProps = {
  message: ActionMessage | null;
  /** Auto-dismiss after this many ms. 0 = never. Default 5000. */
  dismissAfter?: number;
};

/**
 * Inline status banner shown inside the step content panel.
 * Replaces toast notifications so feedback stays in context.
 * Auto-fades out after a few seconds on success; errors persist.
 */
export function InlineActionMessage({ message, dismissAfter = 5000 }: InlineActionMessageProps) {
  const { t } = useTranslation('onboarding');
  const [visible, setVisible] = useState(false);

  useEffect(() => {
    if (!message) {
      setVisible(false);
      return;
    }
    setVisible(true);

    // Auto-dismiss success messages
    if (message.ok && dismissAfter > 0) {
      const timer = setTimeout(() => setVisible(false), dismissAfter);
      return () => clearTimeout(timer);
    }
  }, [message, dismissAfter]);

  if (!message || !visible) return null;

  return (
    <div
      className={cn(
        'flex items-start gap-2.5 rounded-lg border px-3.5 py-2.5 text-sm transition-all duration-300 animate-in fade-in slide-in-from-top-1',
        message.ok
          ? 'border-success/20 bg-success/5 text-success'
          : 'border-destructive/20 bg-destructive/5 text-destructive',
      )}
    >
      {message.ok ? (
        <CheckIcon className="mt-0.5 size-4 shrink-0" />
      ) : (
        <CircleAlertIcon className="mt-0.5 size-4 shrink-0" />
      )}
      <span className="min-w-0 flex-1">
        {localizeOnboardingMessage(message.message, t) ?? message.message}
      </span>
    </div>
  );
}
