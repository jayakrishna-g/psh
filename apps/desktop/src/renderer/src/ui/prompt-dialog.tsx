import * as React from 'react';

import { Button } from '@/ui/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/ui/dialog';
import { Input } from '@/ui/input';

type PromptOptions = {
  title: React.ReactNode;
  description?: React.ReactNode;
  defaultValue?: string;
  placeholder?: string;
  confirmLabel?: React.ReactNode;
  cancelLabel?: React.ReactNode;
};

type PromptDialogProps = PromptOptions & {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onSubmit: (value: string) => void;
  onCancel?: () => void;
};

function PromptDialog({
  open,
  onOpenChange,
  title,
  description,
  defaultValue = '',
  placeholder,
  confirmLabel = 'Save',
  cancelLabel = 'Cancel',
  onSubmit,
  onCancel,
}: PromptDialogProps) {
  const [value, setValue] = React.useState(defaultValue);
  const inputRef = React.useRef<HTMLInputElement>(null);

  React.useEffect(() => {
    if (!open) return;
    setValue(defaultValue);
    queueMicrotask(() => inputRef.current?.select());
  }, [defaultValue, open]);

  const handleOpenChange = (nextOpen: boolean) => {
    onOpenChange(nextOpen);
    if (!nextOpen) onCancel?.();
  };

  return (
    <Dialog open={open} onOpenChange={handleOpenChange}>
      <DialogContent className="max-w-sm">
        <form
          className="flex flex-col gap-4"
          onSubmit={(event) => {
            event.preventDefault();
            onSubmit(value);
          }}
        >
          <DialogHeader>
            <DialogTitle>{title}</DialogTitle>
            {description && <DialogDescription>{description}</DialogDescription>}
          </DialogHeader>
          <Input
            ref={inputRef}
            value={value}
            onChange={(event) => setValue(event.target.value)}
            placeholder={placeholder}
          />
          <DialogFooter className="gap-2 sm:gap-2">
            <Button type="button" variant="outline" onClick={() => handleOpenChange(false)}>
              {cancelLabel}
            </Button>
            <Button type="submit">{confirmLabel}</Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

function usePromptDialog() {
  const [request, setRequest] = React.useState<{
    options: PromptOptions;
    resolve: (value: string | null) => void;
  } | null>(null);

  const settle = React.useCallback((value: string | null) => {
    setRequest((current) => {
      current?.resolve(value);
      return null;
    });
  }, []);

  const prompt = React.useCallback((options: PromptOptions) => (
    new Promise<string | null>((resolve) => {
      setRequest({ options, resolve });
    })
  ), []);

  React.useEffect(() => () => {
    setRequest((current) => {
      current?.resolve(null);
      return null;
    });
  }, []);

  const dialog = request ? (
    <PromptDialog
      open
      {...request.options}
      onOpenChange={(open) => {
        if (!open) settle(null);
      }}
      onCancel={() => settle(null)}
      onSubmit={(value) => settle(value)}
    />
  ) : null;

  return { prompt, promptDialog: dialog };
}

export { PromptDialog, usePromptDialog };
export type { PromptOptions };
