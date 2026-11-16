import type { ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { CheckIcon, CircleAlertIcon, CircleIcon, CircleMinusIcon } from 'lucide-react';
import { Badge } from '@/ui/badge';
import { Button } from '@/ui/button';
import { cn } from '@/lib/utils';
import type { OnboardingActionId, OnboardingItem, OnboardingItemId, OnboardingItemStatus } from '@/lib/rpc';
import { OnboardingActionButton } from './OnboardingActionButton';
import {
  localizeOnboardingMessage,
  onboardingItemDescription,
  onboardingItemLabel,
} from '../lib/localize-onboarding';

type OnboardingItemCardProps = {
  item: OnboardingItem;
  icon?: ReactNode;
  busyAction: string | null;
  onRunAction: (itemId: OnboardingItemId, actionId: OnboardingActionId | string) => void;
  onSkip?: (itemId: OnboardingItemId) => void;
  hideActions?: boolean;
  children?: ReactNode;
};

function statusLabel(status: OnboardingItemStatus, t: (key: string) => string): string {
  if (status === 'complete') return t('complete');
  if (status === 'skipped') return t('skipped');
  if (status === 'failed') return t('failed');
  if (status === 'blocked') return t('blocked');
  return t('pending');
}

function StatusIcon({ status }: { status: OnboardingItemStatus }) {
  if (status === 'complete') return <CheckIcon size="1em" className="text-success" />;
  if (status === 'skipped') return <CircleMinusIcon size="1em" className="text-muted-foreground" />;
  if (status === 'failed' || status === 'blocked') return <CircleAlertIcon size="1em" className="text-destructive" />;
  return <CircleIcon size="1em" className="text-muted-foreground" />;
}

function statusVariant(status: OnboardingItemStatus): 'default' | 'secondary' | 'outline' | 'destructive' {
  if (status === 'complete') return 'secondary';
  if (status === 'failed' || status === 'blocked') return 'destructive';
  return 'outline';
}

function commandFrom(item: OnboardingItem): string | null {
  for (const action of item.actions) {
    if (action.command) return action.command;
  }
  const command = item.metadata.installCommand ?? item.metadata.loginCommand;
  return typeof command === 'string' ? command : null;
}

export function OnboardingItemCard({
  item,
  icon,
  busyAction,
  onRunAction,
  onSkip,
  hideActions = false,
  children,
}: OnboardingItemCardProps) {
  const { t } = useTranslation('onboarding');
  const command = commandFrom(item);
  const detail = item.detail
    ? localizeOnboardingMessage(item.detail, t) ?? item.detail
    : onboardingItemDescription(item, t);
  const error = localizeOnboardingMessage(item.error, t) ?? item.error;
  return (
    <div className={cn(
      'rounded-lg border border-border/60 bg-card p-4',
      item.required && item.status !== 'complete' && 'border-primary/40',
      item.experimental && 'opacity-50',
    )}>
      <div className="flex items-start gap-3">
        <div className="flex size-9 shrink-0 items-center justify-center rounded-md bg-accent">
          {icon ?? <StatusIcon status={item.status} />}
        </div>
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-2">
            <span className="font-medium">{onboardingItemLabel(item, t)}</span>
            <Badge variant={statusVariant(item.status)}>{statusLabel(item.status, t)}</Badge>
            {item.required && <Badge variant="outline">{t('required')}</Badge>}
            {item.experimental && <Badge variant="outline" className="border-warning/40 text-warning">{t('experimental')}</Badge>}
          </div>
          <p className="mt-1 text-sm text-muted-foreground">{detail}</p>
          {error && (
            <p className="mt-1 text-sm text-destructive">{error}</p>
          )}
          {command && (
            <p className="mt-2 truncate font-mono text-xs text-muted-foreground" title={command}>
              {command}
            </p>
          )}
        </div>
      </div>

      {children && <div className="mt-4">{children}</div>}

      {!hideActions && (item.actions.length > 0 || onSkip) && (
        <div className="mt-4 flex flex-wrap justify-end gap-2">
          {!item.required && item.status === 'pending' && onSkip && (
            <Button type="button" size="sm" variant="ghost" onClick={() => onSkip(item.id)}>
              {t('skip')}
            </Button>
          )}
          {item.actions.map((action) => (
            <OnboardingActionButton
              key={action.id}
              itemId={item.id}
              action={action}
              busy={busyAction === `${item.id}:${action.id}`}
              onRunAction={onRunAction}
            />
          ))}
        </div>
      )}
    </div>
  );
}
