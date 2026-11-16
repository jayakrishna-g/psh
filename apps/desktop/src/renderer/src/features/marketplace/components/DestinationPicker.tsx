import { useTranslation } from 'react-i18next';
import { FolderIcon, GlobeIcon } from 'lucide-react';
import { RadioGroup, RadioGroupItem } from '@/ui/radio-group';
import { cn } from '@/lib/utils';
import type { InstallDestination } from '@/features/marketplace/hooks/use-install-mutation';

export function DestinationPicker({
  value,
  onChange,
  workspaceLabel,
  workspacePath,
  disabledReasons = {},
}: {
  value: InstallDestination;
  onChange: (value: InstallDestination) => void;
  workspaceLabel?: string | null;
  workspacePath?: string | null;
  /** Locations that can't be chosen, with why (shown in place of their description). */
  disabledReasons?: Partial<Record<InstallDestination, string>>;
}) {
  const { t } = useTranslation('marketplace');
  const workspaceDisabled = !workspacePath || Boolean(disabledReasons.workspace);
  const globalDisabled = Boolean(disabledReasons.global);
  return (
    <RadioGroup
      value={value}
      onValueChange={(next) => onChange(next as InstallDestination)}
      className="w-full min-w-0 gap-2"
    >
      <label className={cn(
        'flex w-full min-w-0 cursor-pointer items-center gap-3 overflow-hidden rounded-md border px-3 py-2 transition-colors',
        value === 'workspace' ? 'border-primary bg-primary/5' : 'border-border/50 hover:bg-hover',
        workspaceDisabled && 'cursor-not-allowed opacity-50',
      )}>
        <RadioGroupItem value="workspace" disabled={workspaceDisabled} className="shrink-0" />
        <FolderIcon className="size-4 shrink-0 text-muted-foreground" />
        <div className="min-w-0 flex-1 overflow-hidden">
          <div className="text-sm font-medium">{t('workspace')}</div>
          <div className="truncate text-xs text-muted-foreground">
            {disabledReasons.workspace
              || (workspacePath ? `${workspaceLabel || t('current_workspace')} · ${workspacePath}` : t('no_active_workspace'))}
          </div>
        </div>
      </label>

      <label className={cn(
        'flex w-full min-w-0 cursor-pointer items-center gap-3 overflow-hidden rounded-md border px-3 py-2 transition-colors',
        value === 'global' ? 'border-primary bg-primary/5' : 'border-border/50 hover:bg-hover',
        globalDisabled && 'cursor-not-allowed opacity-50',
      )}>
        <RadioGroupItem value="global" disabled={globalDisabled} className="shrink-0" />
        <GlobeIcon className="size-4 shrink-0 text-muted-foreground" />
        <div className="min-w-0 flex-1 overflow-hidden">
          <div className="text-sm font-medium">{t('global')}</div>
          <div className="truncate text-xs text-muted-foreground">{disabledReasons.global || t('global_desc')}</div>
        </div>
      </label>
    </RadioGroup>
  );
}
