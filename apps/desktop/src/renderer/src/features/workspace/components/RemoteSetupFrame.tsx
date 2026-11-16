import type { ReactNode } from 'react';
import { ArrowLeft } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import type { SpaceIdentity } from '@shared/space-types';
import { Button } from '@/ui/button';
import { PageHeader } from '@/ui/page-header';
import { Separator } from '@/ui/separator';
import { StepIndicator } from '@/routes/_app/workspace/add/-components/step-indicator';

export type RemoteSetupProps = {
  /** Returns a Space id for machine creation, a workspace id for adding a project. */
  onComplete: (id: string) => void | Promise<void>;
  onBack: () => void;
  onCancel?: () => void;
  onBusyChange?: (busy: boolean) => void;
  embedded?: boolean;
  spaceDetails?: ReactNode;
  onSuggestedName?: (name: string) => void;
} & ({ intent: 'space'; spacePreferences: SpaceIdentity } | { intent?: 'project'; spacePreferences?: never });

/** Routes own navigation; dialogs own dismissal. Both reuse the setup lifecycle. */
export function RemoteSetupFrame({ embedded, compact = false, details, title, step, steps, busy, onBack, onCancel, action, children }: {
  embedded: boolean; title: string; step: number; steps: string[]; busy: boolean;
  compact?: boolean; details?: ReactNode;
  onBack: () => void; onCancel?: () => void; action?: ReactNode; children: ReactNode;
}) {
  const { t } = useTranslation('common');
  const { t: ts } = useTranslation('sidebar');
  // Space details count as the first step only where the flow collects them;
  // the Add project dialog embeds the same flows without them.
  const spaceStep = embedded && details !== undefined;
  return <section className="flex h-full min-h-0 flex-col bg-background" aria-label={title}>
    {!embedded && <PageHeader title={title} onBack={busy ? undefined : onBack} />}
    {!compact && <><StepIndicator current={spaceStep ? step + 1 : step} steps={spaceStep ? [ts('space_details'), ...steps] : steps} /><Separator /></>}
    <div className={compact ? 'flex min-h-0 flex-1 flex-col overflow-y-auto' : 'flex min-h-0 flex-1 flex-col overflow-hidden'}>{children}{details}</div>
    {(embedded || action) && <>
      <Separator />
      <div className="flex shrink-0 items-center justify-between gap-2 p-4">
        {embedded && !compact ? <Button variant="ghost" onClick={onBack} disabled={busy}><ArrowLeft data-icon="inline-start" />{t('back')}</Button> : <span />}
        <div className="flex items-center gap-2">
          {onCancel && <Button variant="ghost" onClick={onCancel} disabled={busy}>{t('cancel')}</Button>}
          {action}
        </div>
      </div>
    </>}
  </section>;
}
