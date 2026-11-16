import { useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import type { IconType } from 'react-icons';
import type { WorkspaceAppearance } from '@shared/workspace-appearance';
import { Button } from '@/ui/button';
import { Input } from '@/ui/input';
import { Label } from '@/ui/label';
import { WorkspaceAppearancePicker } from '@/features/workspace/components/WorkspaceAppearancePicker';
import { WorkspaceIcon } from '@/features/workspace/components/WorkspaceIcon';

type AddProjectFinishStepProps = {
  inputId: string;
  /** Where the project lives, as the flow shows it. */
  location: ReactNode;
  locationIcon: IconType;
  label: string;
  labelPlaceholder: string;
  onLabelChange: (label: string) => void;
  appearance: WorkspaceAppearance;
  onAppearanceChange: (appearance: WorkspaceAppearance) => void;
  error: string | null;
  submitting: boolean;
  /** The flow has everything it needs to create the project. */
  canSubmit: boolean;
  onConfirm: () => void;
  /** A dialog puts Add in its footer instead (see AddProjectSubmitButton). */
  hideSubmit?: boolean;
  /** The typed emoji can't be used, so Add stays disabled. */
  onEmojiInvalidChange?: (invalid: boolean) => void;
};

/**
 * The last step of every add-project flow: where the project lives, what
 * it's called, and how it looks — the same icon and color choices as
 * Project settings, previewed as its sidebar tile — then Add.
 */
export function AddProjectFinishStep({
  inputId,
  location,
  locationIcon: LocationIcon,
  label,
  labelPlaceholder,
  onLabelChange,
  appearance,
  onAppearanceChange,
  error,
  submitting,
  canSubmit,
  onConfirm,
  hideSubmit = false,
  onEmojiInvalidChange,
}: AddProjectFinishStepProps) {
  const { t } = useTranslation('workspace');
  const [emojiInvalid, setEmojiInvalid] = useState(false);
  const blocked = submitting || !canSubmit || emojiInvalid;

  return (
    <div className="mx-auto max-w-md space-y-6 pb-8 pt-8" data-add-project-finish>
      <div className="text-center">
        <h2 className="text-sm font-medium">{t('almost_done')}</h2>
        <p className="mt-1 text-sm text-muted-foreground">{t('workspace_name_optional')}</p>
      </div>
      <div className="flex items-center gap-3 rounded-lg border border-border/40 bg-muted/50 px-3 py-2.5">
        <LocationIcon className="h-4 w-4 shrink-0 text-muted-foreground" />
        <span className="truncate text-sm text-muted-foreground">{location}</span>
      </div>
      <div className="flex items-end gap-3">
        <WorkspaceIcon appearance={appearance} variant="tile" className="size-10 shrink-0 rounded-lg" />
        <div className="min-w-0 flex-1 space-y-1.5">
          <Label htmlFor={inputId} className="text-xs">{t('label')}</Label>
          <Input
            id={inputId}
            placeholder={labelPlaceholder}
            value={label}
            onChange={(event) => onLabelChange(event.target.value)}
            className="h-8 text-sm"
            autoFocus
            onKeyDown={(event) => {
              if (event.key === 'Enter' && !blocked) onConfirm();
            }}
          />
        </div>
      </div>
      <div className="flex min-w-0 flex-col gap-4">
        <WorkspaceAppearancePicker
          appearance={appearance}
          onChange={onAppearanceChange}
          disabled={submitting}
          onEmojiInvalidChange={(invalid) => {
            setEmojiInvalid(invalid);
            onEmojiInvalidChange?.(invalid);
          }}
        />
      </div>
      {error && <p className="text-xs text-destructive">{error}</p>}
      {!hideSubmit && (
        <div className="flex justify-end">
          <AddProjectSubmitButton submitting={submitting} disabled={blocked} onClick={onConfirm} />
        </div>
      )}
    </div>
  );
}

/** Add, at the end of the finish step or in the footer of the dialog hosting it. */
export function AddProjectSubmitButton({
  submitting,
  disabled,
  onClick,
}: {
  submitting: boolean;
  disabled: boolean;
  onClick: () => void;
}) {
  const { t } = useTranslation('workspace');
  return (
    <Button onClick={onClick} disabled={disabled}>
      {submitting ? t('adding') : t('add_workspace_button')}
    </Button>
  );
}
