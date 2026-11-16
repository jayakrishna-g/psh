import { useTranslation } from 'react-i18next';
import {
  CheckIcon,
  DownloadIcon,
  LoaderIcon,
  LogInIcon,
  RefreshCwIcon,
  TerminalIcon,
} from 'lucide-react';
import { Button } from '@/ui/button';
import type { OnboardingAction, OnboardingItemId } from '@/lib/rpc';
import { onboardingActionLabel, onboardingActionReason } from '../lib/localize-onboarding';

type OnboardingActionButtonProps = {
  itemId: OnboardingItemId;
  action: OnboardingAction;
  busy: boolean;
  onRunAction: (itemId: OnboardingItemId, actionId: string) => void;
};

function ActionIcon({ kind, busy }: { kind: OnboardingAction['kind']; busy: boolean }) {
  if (busy) return <LoaderIcon size="1em" data-icon="inline-start" className="animate-spin" />;
  if (kind === 'install') return <DownloadIcon size="1em" data-icon="inline-start" />;
  if (kind === 'terminal') return <LogInIcon size="1em" data-icon="inline-start" />;
  if (kind === 'start') return <TerminalIcon size="1em" data-icon="inline-start" />;
  if (kind === 'mark') return <CheckIcon size="1em" data-icon="inline-start" />;
  return <RefreshCwIcon size="1em" data-icon="inline-start" />;
}

export function OnboardingActionButton({
  itemId,
  action,
  busy,
  onRunAction,
}: OnboardingActionButtonProps) {
  const { t } = useTranslation('onboarding');
  return (
    <Button
      type="button"
      size="sm"
      variant={action.variant ?? (action.kind === 'check' ? 'ghost' : 'outline')}
      disabled={busy || action.disabled}
      title={onboardingActionReason(action, t) ?? action.command ?? undefined}
      onClick={() => onRunAction(itemId, action.id)}
    >
      <ActionIcon kind={action.kind} busy={busy} />
      {busy ? t('working') : onboardingActionLabel(action, t)}
    </Button>
  );
}
