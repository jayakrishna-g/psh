import * as React from 'react';
import { useTranslation } from 'react-i18next';
import { Button } from '@/ui/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/ui/dialog';

type ConfirmOptions = {
  title: React.ReactNode;
  description?: React.ReactNode;
  confirmLabel?: React.ReactNode;
  cancelLabel?: React.ReactNode;
  variant?: 'default' | 'destructive';
  /** Raise the content above a full-screen global blocker (z-index 100). */
  layer?: 'default' | 'global-blocker';
  /** An extra opt-in shown above the buttons, for a decision that rides along
   *  with the confirmation rather than deserving a dialog of its own.
   *
   *  Its state lives here rather than in the caller: `confirm()` snapshots the
   *  options, so a caller-controlled element would render frozen at the value
   *  it had when the dialog opened. `onChange` reports every toggle instead,
   *  which keeps `confirm()` resolving to a plain boolean for its ten callers.
   */
  checkbox?: {
    label: React.ReactNode;
    defaultChecked?: boolean;
    onChange: (checked: boolean) => void;
  };
};

type ConfirmDialogProps = ConfirmOptions & {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onConfirm: () => void;
  onCancel?: () => void;
};

function ConfirmDialog({
  open,
  onOpenChange,
  title,
  description,
  confirmLabel,
  cancelLabel,
  variant = 'default',
  layer = 'default',
  checkbox,
  onConfirm,
  onCancel,
}: ConfirmDialogProps) {
  const [checked, setChecked] = React.useState(checkbox?.defaultChecked ?? false);
  const { t } = useTranslation(['dialogs', 'common']);
  const finalConfirmLabel = confirmLabel ?? t('common:continue');
  const finalCancelLabel = cancelLabel ?? t('common:cancel');
  const handleOpenChange = (nextOpen: boolean) => {
    onOpenChange(nextOpen);
    if (!nextOpen) onCancel?.();
  };

  return (
    <Dialog open={open} onOpenChange={handleOpenChange}>
      <DialogContent className={layer === 'global-blocker' ? 'z-110 max-w-sm' : 'max-w-sm'}>
        <DialogHeader>
          <DialogTitle>{title}</DialogTitle>
          {description && <DialogDescription>{description}</DialogDescription>}
        </DialogHeader>
        {checkbox && (
          <label className="flex cursor-pointer items-start gap-2 text-sm">
            <input
              type="checkbox"
              className="mt-0.5 size-4 shrink-0 cursor-pointer accent-destructive"
              checked={checked}
              onChange={(event) => {
                setChecked(event.target.checked);
                checkbox.onChange(event.target.checked);
              }}
            />
            <span className="text-muted-foreground">{checkbox.label}</span>
          </label>
        )}
        <DialogFooter className="gap-2 sm:gap-2">
          <Button variant="outline" onClick={() => handleOpenChange(false)}>
            {finalCancelLabel}
          </Button>
          <Button variant={variant === 'destructive' ? 'destructive' : 'default'} onClick={onConfirm}>
            {finalConfirmLabel}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

function useConfirmDialog() {
  const [request, setRequest] = React.useState<{
    options: ConfirmOptions;
    resolve: (confirmed: boolean) => void;
  } | null>(null);

  const settle = React.useCallback((confirmed: boolean) => {
    setRequest((current) => {
      current?.resolve(confirmed);
      return null;
    });
  }, []);

  const confirm = React.useCallback((options: ConfirmOptions) => (
    new Promise<boolean>((resolve) => {
      setRequest({ options, resolve });
    })
  ), []);

  React.useEffect(() => () => {
    setRequest((current) => {
      current?.resolve(false);
      return null;
    });
  }, []);

  const dialog = request ? (
    <ConfirmDialog
      open
      {...request.options}
      onOpenChange={(open) => {
        if (!open) settle(false);
      }}
      onCancel={() => settle(false)}
      onConfirm={() => settle(true)}
    />
  ) : null;

  return { confirm, confirmDialog: dialog };
}

export { ConfirmDialog, useConfirmDialog };
export type { ConfirmOptions };
