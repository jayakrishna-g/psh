import { useTranslation } from 'react-i18next';
import { RefreshCwIcon } from 'lucide-react';
import { Button } from '@/ui/button';
import { InlineTerminal } from '@/features/terminal/components/InlineTerminal';

type OnboardingTerminalPanelProps = {
  command: string | null;
  terminalKey: number;
  onCheckStatus: () => void;
};

export function OnboardingTerminalPanel({
  command,
  terminalKey,
  onCheckStatus,
}: OnboardingTerminalPanelProps) {
  const { t } = useTranslation('onboarding');
  if (!command) return null;

  return (
    <div className="flex flex-col gap-2 rounded-lg border border-border/60 p-3">
      <div className="flex items-center justify-between gap-3">
        <span className="text-sm font-medium">{t('login_terminal')}</span>
        <Button type="button" size="sm" variant="outline" onClick={onCheckStatus}>
          <RefreshCwIcon size="1em" data-icon="inline-start" />
          {t('check_status')}
        </Button>
      </div>
      <InlineTerminal key={terminalKey} initialCommand={command} height={220} />
    </div>
  );
}
