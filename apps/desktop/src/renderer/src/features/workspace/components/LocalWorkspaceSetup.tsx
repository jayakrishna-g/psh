import { useEffect, useId, useState } from 'react';
import type { WorkspaceAppearance } from '@shared/workspace-appearance';
import { useTranslation } from 'react-i18next';
import { useQueryClient } from '@tanstack/react-query';
import { Input } from '@/ui/input';
import { Label } from '@/ui/label';
import { cn } from '@/lib/utils';
import { messageFromElectronError } from '@/lib/localize-electron-error';
import { getElectronAPI } from '@/lib/rpc';
import { queryKeys } from '@/lib/query-keys';
import { AddProjectSubmitButton } from '@/routes/_app/workspace/add/-components/finish-step';
import { applyNewWorkspaceAppearance } from '@/features/workspace/lib/new-workspace-appearance';
import { ProjectFolderField } from './ProjectFolderField';
import { RemoteSetupFrame } from './RemoteSetupFrame';
import { WorkspaceAppearancePicker } from './WorkspaceAppearancePicker';
import { WorkspaceIcon } from './WorkspaceIcon';

type LocalWorkspaceSetupProps = {
  /** Hosted by the Add project dialog, which owns the title and dismissal. */
  embedded?: boolean;
  onBack: () => void;
  onCancel?: () => void;
  onBusyChange?: (busy: boolean) => void;
  onComplete: (workspaceId: string) => void | Promise<void>;
};

/**
 * Adds a folder on this machine as a project, in one form: the folder (from
 * the system's folder dialog, or dropped in), its name, and how it looks.
 */
export function LocalWorkspaceSetup({
  embedded = false,
  onBack,
  onCancel,
  onBusyChange,
  onComplete,
}: LocalWorkspaceSetupProps) {
  const { t } = useTranslation('workspace');
  const { t: te } = useTranslation('errors');
  const queryClient = useQueryClient();
  const nameId = useId();

  const [folder, setFolder] = useState<string | null>(null);
  const [label, setLabel] = useState('');
  const [appearance, setAppearance] = useState<WorkspaceAppearance>({});
  const [error, setError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [emojiInvalid, setEmojiInvalid] = useState(false);
  useEffect(() => { onBusyChange?.(submitting); }, [onBusyChange, submitting]);

  const canSubmit = Boolean(folder) && !submitting && !emojiInvalid;

  const handleConfirm = async () => {
    if (!folder || !canSubmit) return;
    setError(null);
    setSubmitting(true);
    try {
      const result = await getElectronAPI().initWorkspace(folder, label, { restoreArchived: true });
      await applyNewWorkspaceAppearance('local', result.workspaceId, appearance);
      await queryClient.invalidateQueries({ queryKey: queryKeys.workspaces() });
      await onComplete(result.workspaceId);
    } catch (err) {
      setError(messageFromElectronError(err, te('failed_create_workspace'), te));
      setSubmitting(false);
    }
  };

  const folderName = folder?.split(/[\\/]/).filter(Boolean).pop() ?? '';

  return (
    <RemoteSetupFrame
      embedded={embedded}
      compact
      title={t('add_local_workspace')}
      step={1}
      steps={[]}
      busy={submitting}
      onCancel={onCancel}
      onBack={onBack}
      action={(
        <AddProjectSubmitButton
          submitting={submitting}
          disabled={!canSubmit}
          onClick={() => void handleConfirm()}
        />
      )}
    >
      <div className={cn('flex flex-col gap-5', embedded ? 'px-5 pb-5' : 'mx-auto w-full max-w-xl px-6 py-6')}>
        <div className="flex flex-col gap-2">
          <span className="text-sm font-medium">{t('step_folder')}</span>
          <ProjectFolderField
            value={folder}
            onChange={(path) => {
              setFolder(path);
              setError(null);
            }}
            disabled={submitting}
            onDropRejected={() => setError(t('project_folder_drop_file'))}
          />
        </div>

        <div className="flex flex-col gap-2">
          <Label htmlFor={nameId}>{t('project_name')}</Label>
          <div className="flex items-center gap-3">
            {/* The project as the sidebar will show it. */}
            <WorkspaceIcon appearance={appearance} variant="tile" className="size-9 shrink-0 rounded-lg" />
            <Input
              id={nameId}
              value={label}
              onChange={(event) => setLabel(event.target.value)}
              placeholder={folderName || t('workspace_name_placeholder')}
              disabled={submitting}
              className="h-9"
              onKeyDown={(event) => {
                if (event.key === 'Enter' && canSubmit) void handleConfirm();
              }}
            />
          </div>
        </div>

        <WorkspaceAppearancePicker
          appearance={appearance}
          onChange={setAppearance}
          disabled={submitting}
          onEmojiInvalidChange={setEmojiInvalid}
        />

        {error && <p role="alert" className="text-xs text-destructive">{error}</p>}
      </div>
    </RemoteSetupFrame>
  );
}
