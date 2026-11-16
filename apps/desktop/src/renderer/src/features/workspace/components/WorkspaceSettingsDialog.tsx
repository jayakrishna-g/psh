import { useEffect, useId, useRef, useState, type FormEvent, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { Check, Copy, FolderOpen, RotateCcw } from 'lucide-react';
import type { WorkspaceAppearance, WorkspaceEditPatch } from '@shared/workspace-appearance';
import { Button } from '@/ui/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from '@/ui/dialog';
import { Input } from '@/ui/input';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/ui/tooltip';
import { getElectronAPI } from '@/lib/rpc';
import { messageFromElectronError } from '@/lib/localize-electron-error';
import { abbreviateHomePath } from '@/lib/display-path';
import {
  buildWorkspaceEditPatch,
  workspaceEditDraft,
  type WorkspaceEditDraft,
} from '../lib/workspace-edit';
import { WorkspaceAppearancePicker } from './WorkspaceAppearancePicker';
import { WorkspaceIcon } from './WorkspaceIcon';
import { useStableCallback } from '@/hooks/use-stable-callback';
import { settle } from '@/lib/settle';

const COPIED_FEEDBACK_MS = 1_500;

export type EditableWorkspace = {
  label: string;
  appearance?: WorkspaceAppearance | null;
  /** Folder or remote path, shown so it is clear which project is edited. */
  location: string;
  /** Local folder the "Open folder" action reveals; absent for remote projects. */
  revealPath?: string;
};

type WorkspaceSettingsDialogProps = {
  workspace: EditableWorkspace;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onSave: (patch: WorkspaceEditPatch) => Promise<void>;
};

/**
 * Project settings: the name, icon and color a project wears in the sidebar,
 * chat tabs and hover cards, plus where it lives. Opened from the project's
 * menu in the sidebar. Changes apply on Save; Cancel (or Escape) discards
 * them, and the dialog cannot be dismissed while a save is in flight.
 */
export function WorkspaceSettingsDialog({
  workspace,
  open,
  onOpenChange,
  onSave,
}: WorkspaceSettingsDialogProps) {
  const { t } = useTranslation('sidebar');
  const { t: tc } = useTranslation('common');
  const { t: te } = useTranslation('errors');
  const nameId = useId();
  const errorId = useId();
  const nameInputRef = useRef<HTMLInputElement>(null);
  const [draft, setDraft] = useState<WorkspaceEditDraft>(() => workspaceEditDraft(workspace));
  const [emojiInvalid, setEmojiInvalid] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // Start every opening from the stored values so a cancelled edit never
  // lingers. Deliberately keyed on `open` only: a background refresh of the
  // workspace while the dialog is up must not clobber what the user typed.
  const resetDraft = useStableCallback(() => {
    setDraft(workspaceEditDraft(workspace));
    setError(null);
  });
  useEffect(() => {
    if (open) resetDraft();
  }, [open, resetDraft]);

  const patch = buildWorkspaceEditPatch(workspace, draft);
  const labelMissing = !draft.label.trim();
  const isDefaultAppearance = !draft.appearance.icon && !draft.appearance.color;

  const setAppearance = (next: WorkspaceAppearance) => {
    setError(null);
    setDraft((current) => ({ ...current, appearance: next }));
  };

  const handleOpenChange = (next: boolean) => {
    if (!next && saving) return;
    onOpenChange(next);
  };

  const submit = async (event?: FormEvent) => {
    event?.preventDefault();
    if (saving || labelMissing || emojiInvalid) return;
    if (!patch) {
      onOpenChange(false);
      return;
    }
    setSaving(true);
    setError(null);
    const settled = await settle(async () => {
      await onSave(patch);
      onOpenChange(false);
    });
    if (!settled.ok) {
      const err = settled.error;
      setError(messageFromElectronError(err, t('failed_edit_workspace'), te));
    }
    setSaving(false);
  };

  return (
    <Dialog open={open} onOpenChange={handleOpenChange}>
      <DialogContent
        // The dialog is a grid; `grid-cols-1` + `min-w-0` below keep a long
        // path from widening the column past the dialog.
        className="max-w-lg grid-cols-1 gap-0 overflow-hidden p-0"
        data-workspace-settings-dialog
        onOpenAutoFocus={(event) => {
          event.preventDefault();
          nameInputRef.current?.focus();
          nameInputRef.current?.select();
        }}
      >
        <DialogHeader className="min-w-0 space-y-1 px-6 pb-4 pt-5 pr-12">
          <DialogTitle>{t('edit_workspace_title')}</DialogTitle>
          <DialogDescription>{t('edit_workspace_desc')}</DialogDescription>
        </DialogHeader>

        <form className="flex min-w-0 flex-col" onSubmit={(event) => void submit(event)}>
          <div className="flex max-h-[min(34rem,70vh)] min-w-0 flex-col gap-6 overflow-y-auto px-6 pb-5">
            <SettingsSection title={t('workspace_settings_general')}>
              <div className="flex min-w-0 items-center gap-3">
                <WorkspaceIcon appearance={draft.appearance} variant="tile" className="size-12 shrink-0 rounded-xl" />
                <div className="flex min-w-0 flex-1 flex-col gap-1.5">
                  <label htmlFor={nameId} className="sr-only">{t('workspace_name')}</label>
                  <Input
                    ref={nameInputRef}
                    id={nameId}
                    value={draft.label}
                    disabled={saving}
                    placeholder={t('workspace_name')}
                    aria-invalid={labelMissing || Boolean(error)}
                    aria-describedby={error ? errorId : undefined}
                    onChange={(event) => {
                      const label = event.target.value;
                      setError(null);
                      setDraft((current) => ({ ...current, label }));
                    }}
                    className="h-8"
                  />
                  <LocationRow location={workspace.location} revealPath={workspace.revealPath} />
                </div>
              </div>
            </SettingsSection>

            <SettingsSection title={t('workspace_settings_appearance')}>
              <WorkspaceAppearancePicker
                appearance={draft.appearance}
                onChange={setAppearance}
                disabled={saving}
                onEmojiInvalidChange={setEmojiInvalid}
              />
            </SettingsSection>

            {error && (
              <p id={errorId} role="alert" className="text-sm text-destructive">
                {error}
              </p>
            )}
          </div>

          <div className="flex min-w-0 items-center justify-between gap-2 border-t border-border/60 bg-muted/20 px-6 py-3">
            <Button
              type="button"
              variant="ghost"
              size="sm"
              className="-ml-2 text-muted-foreground"
              disabled={saving || isDefaultAppearance}
              onClick={() => setAppearance({})}
            >
              <RotateCcw aria-hidden />
              {t('workspace_appearance_reset')}
            </Button>
            <div className="flex items-center gap-2">
              <Button type="button" variant="outline" size="sm" disabled={saving} onClick={() => handleOpenChange(false)}>
                {tc('cancel')}
              </Button>
              <Button type="submit" size="sm" disabled={saving || labelMissing || emojiInvalid}>
                {saving ? t('saving_workspace') : tc('save')}
              </Button>
            </div>
          </div>
        </form>
      </DialogContent>
    </Dialog>
  );
}

function SettingsSection({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section className="flex min-w-0 flex-col gap-3">
      <h3 className="text-sm font-medium text-foreground">{title}</h3>
      {children}
    </section>
  );
}

/** Where the project lives: the path (home-abbreviated), copyable, openable when local. */
function LocationRow({ location, revealPath }: { location: string; revealPath?: string }) {
  const { t } = useTranslation('sidebar');
  const [copied, setCopied] = useState(false);
  const timerRef = useRef<number>(0);
  useEffect(() => () => window.clearTimeout(timerRef.current), []);

  const copy = async () => {
    try {
      await navigator.clipboard.writeText(location);
      setCopied(true);
      window.clearTimeout(timerRef.current);
      timerRef.current = window.setTimeout(() => setCopied(false), COPIED_FEEDBACK_MS);
    } catch {
      // Clipboard can be unavailable (permissions, blurred window); nothing to undo.
    }
  };

  return (
    <div className="flex min-w-0 items-center gap-1">
      <span className="sr-only">{t('workspace_location')}</span>
      <span className="min-w-0 flex-1 truncate font-mono text-xs text-muted-foreground" title={location}>
        {abbreviateHomePath(location)}
      </span>
      <LocationAction label={copied ? t('workspace_path_copied') : t('workspace_copy_path')} onClick={() => void copy()}>
        {copied ? <Check aria-hidden className="text-success" /> : <Copy aria-hidden />}
      </LocationAction>
      {revealPath && (
        <LocationAction
          label={t('workspace_open_folder')}
          onClick={() => void getElectronAPI().revealPath(revealPath)}
        >
          <FolderOpen aria-hidden />
        </LocationAction>
      )}
    </div>
  );
}

function LocationAction({ label, onClick, children }: { label: string; onClick: () => void; children: ReactNode }) {
  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <Button
            type="button"
            variant="ghost"
            size="icon-xs"
            className="shrink-0 text-muted-foreground hover:text-foreground"
            aria-label={label}
            onClick={onClick}
          />
        }
      >
        {children}
      </TooltipTrigger>
      <TooltipContent side="bottom">{label}</TooltipContent>
    </Tooltip>
  );
}
