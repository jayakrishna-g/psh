import * as React from 'react';
import { useTranslation } from 'react-i18next';
import { Dialog as DialogPrimitive } from '@base-ui/react/dialog';
import { XIcon } from 'lucide-react';

import { Button } from '@/ui/button';

import { cn } from '@/lib/utils';
import { GLASS_OVERLAY_CLASS, MODAL_SURFACE_CLASS } from '@/ui/menu-surface';
import {
  OverlayDismissProvider,
  overlayFocus,
  useOverlayDismiss,
  useRegisterOverlayDismiss,
  type OverlayDismissProps,
  type OverlayFocusProps,
} from './overlay-events';
import { useVisibleOverlay } from './overlay-visibility';

function Dialog({ children, ...props }: DialogPrimitive.Root.Props) {
  const state = useVisibleOverlay(props);
  const dismiss = useOverlayDismiss(state.onOpenChange);
  return (
    <OverlayDismissProvider value={dismiss.handlers}>
      <DialogPrimitive.Root {...props} {...state} onOpenChange={dismiss.onOpenChange}>
        {children}
      </DialogPrimitive.Root>
    </OverlayDismissProvider>
  );
}

function DialogTrigger(props: DialogPrimitive.Trigger.Props) {
  return <DialogPrimitive.Trigger data-slot="dialog-trigger" {...props} />;
}

const DialogPortal = DialogPrimitive.Portal;

function DialogClose(props: DialogPrimitive.Close.Props) {
  return <DialogPrimitive.Close data-slot="dialog-close" {...props} />;
}

function DialogOverlay({ className, ...props }: DialogPrimitive.Backdrop.Props) {
  return (
    <DialogPrimitive.Backdrop
      data-slot="dialog-overlay"
      className={cn(
        'fixed inset-0 z-50 transition-all duration-200 data-starting-style:opacity-0 data-ending-style:opacity-0',
        GLASS_OVERLAY_CLASS,
        className,
      )}
      {...props}
    />
  );
}

/**
 * T3 Code's dialog popup (dialog-styles.ts): a glass column with the large
 * radius that steps back, smaller and dimmer, while a dialog opens over it.
 * Centred on the window rather than in T3's grid viewport, and padded here
 * because this app's dialogs lay out their own header, body and footer.
 */
const DIALOG_POPUP_CLASS =
  'fixed left-1/2 top-1/2 z-50 flex max-h-[calc(100dvh-2rem)] w-[calc(100vw-2rem)] min-w-0 max-w-lg -translate-x-1/2 -translate-y-[calc(50%+1.25rem*var(--nested-dialogs))] scale-[calc(1-0.1*var(--nested-dialogs))] flex-col gap-4 overflow-y-auto rounded-2xl p-6 text-popover-foreground opacity-[calc(1-0.1*var(--nested-dialogs))] outline-none transition-[scale,opacity,translate] duration-200 ease-in-out will-change-transform data-nested-dialog-open:origin-top data-starting-style:scale-98 data-starting-style:opacity-0 data-ending-style:scale-98 data-ending-style:opacity-0 [-webkit-app-region:no-drag]';

type DialogContentProps = DialogPrimitive.Popup.Props &
  OverlayFocusProps &
  OverlayDismissProps & {
    /** The corner ✕; off for surfaces that close some other way. */
    showCloseButton?: boolean;
  };

function DialogContent({
  className,
  children,
  showCloseButton = true,
  onOpenAutoFocus,
  onCloseAutoFocus,
  onEscapeKeyDown,
  onPointerDownOutside,
  onFocusOutside,
  onInteractOutside,
  ...props
}: DialogContentProps) {
  const { t } = useTranslation('common');
  useRegisterOverlayDismiss({ onEscapeKeyDown, onPointerDownOutside, onFocusOutside, onInteractOutside });
  return (
    <DialogPortal>
      <DialogOverlay />
      <DialogPrimitive.Popup
        data-slot="dialog-content"
        {...overlayFocus({ onOpenAutoFocus, onCloseAutoFocus })}
        className={cn(
          MODAL_SURFACE_CLASS,
          DIALOG_POPUP_CLASS,
          className,
        )}
        {...props}
      >
        {children}
        {showCloseButton && (
          <DialogPrimitive.Close
            aria-label={t('close')}
            className="absolute end-2 top-2"
            render={<Button size="icon" variant="ghost" />}
          >
            <XIcon />
          </DialogPrimitive.Close>
        )}
      </DialogPrimitive.Popup>
    </DialogPortal>
  );
}

const DialogHeader = ({
  className,
  ...props
}: React.HTMLAttributes<HTMLDivElement>) => (
  <div
    className={cn(
      "flex flex-col gap-2 text-left",
      className
    )}
    {...props}
  />
)
DialogHeader.displayName = "DialogHeader"

const DialogFooter = ({
  className,
  ...props
}: React.HTMLAttributes<HTMLDivElement>) => (
  <div
    className={cn(
      "flex flex-col-reverse gap-2 sm:flex-row sm:justify-end",
      className
    )}
    {...props}
  />
)
DialogFooter.displayName = "DialogFooter"

function DialogTitle({ className, ...props }: DialogPrimitive.Title.Props) {
  return (
    <DialogPrimitive.Title
      data-slot="dialog-title"
      className={cn('wrap-anywhere text-xl font-semibold leading-none', className)}
      {...props}
    />
  );
}

function DialogDescription({ className, ...props }: DialogPrimitive.Description.Props) {
  return (
    <DialogPrimitive.Description
      data-slot="dialog-description"
      className={cn('text-sm text-muted-foreground', className)}
      {...props}
    />
  );
}

export {
  Dialog,
  DialogPortal,
  DialogOverlay,
  DialogTrigger,
  DialogClose,
  DialogContent,
  DialogHeader,
  DialogFooter,
  DialogTitle,
  DialogDescription,
};
