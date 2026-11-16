import { useState, type DragEvent } from 'react';
import { useTranslation } from 'react-i18next';
import { FolderPlusIcon, MonitorIcon } from 'lucide-react';
import { cn } from '@/lib/utils';
import { getElectronAPI } from '@/lib/rpc';
import { partitionDroppedLocalItems } from '@/features/chat/scratchpad/drag-and-drop';
import { settle } from '@/lib/settle';

type ProjectFolderFieldProps = {
  value: string | null;
  onChange: (path: string) => void;
  disabled?: boolean;
  /** Something other than a folder was dropped. */
  onDropRejected?: () => void;
};

/**
 * A local project's folder: chosen in the system's folder dialog, or dragged
 * in from Finder or Explorer.
 */
export function ProjectFolderField({
  value,
  onChange,
  disabled = false,
  onDropRejected,
}: ProjectFolderFieldProps) {
  const { t } = useTranslation('workspace');
  const [choosing, setChoosing] = useState(false);
  const [dragging, setDragging] = useState(false);

  const choose = async () => {
    // Clicks while the system dialog is up are ignored rather than disabled,
    // so focus is still on the field when it closes.
    if (choosing) return;
    setChoosing(true);
    const settled = await settle(async () => {
      const folder = await getElectronAPI()?.selectFolder?.();
      if (folder) onChange(folder);
    });
    setChoosing(false);
    if (!settled.ok) throw settled.error;
  };

  const handleDrop = (event: DragEvent<HTMLButtonElement>) => {
    event.preventDefault();
    setDragging(false);
    if (disabled) return;
    const dropped = partitionDroppedLocalItems(
      event.dataTransfer,
      (file) => getElectronAPI().resolveDroppedFilePath(file),
    );
    const [first] = dropped.folders;
    if (first) onChange(first.path);
    else if (dropped.files.length > 0 || dropped.unresolvedFolderNames.length > 0) onDropRejected?.();
  };

  return (
    <button
      type="button"
      disabled={disabled}
      aria-busy={choosing}
      onClick={() => void choose()}
      onDragOver={(event) => {
        event.preventDefault();
        setDragging(true);
      }}
      onDragLeave={() => setDragging(false)}
      onDrop={handleDrop}
      className={cn(
        'flex min-h-24 w-full items-center justify-center gap-2 rounded-lg border border-dashed px-4 py-5 text-sm transition-colors disabled:cursor-default',
        dragging
          ? 'border-primary/60 bg-primary/5 text-foreground'
          : 'border-border bg-muted/30 text-muted-foreground hover:border-primary/40 hover:bg-hover hover:text-foreground',
      )}
      data-project-folder-zone={value ? 'chosen' : 'empty'}
    >
      {value ? (
        <>
          <MonitorIcon aria-hidden className="size-4 shrink-0" />
          <span className="min-w-0 truncate text-foreground" title={value}>{value}</span>
          <span className="shrink-0 text-xs font-medium text-primary">{t('project_folder_change')}</span>
        </>
      ) : (
        <>
          <FolderPlusIcon aria-hidden className="size-4 shrink-0" />
          <span>{t('project_folder_choose_or_drop')}</span>
        </>
      )}
    </button>
  );
}
