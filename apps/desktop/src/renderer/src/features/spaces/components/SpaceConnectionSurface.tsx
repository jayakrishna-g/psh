import { useEffect, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { Alert, AlertDescription, AlertTitle } from '@/ui/alert';
import { Button } from '@/ui/button';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/ui/dialog';
import { ComposerBanner, type ComposerBannerPriority, type ComposerBannerVariant } from '@/features/chat/components/composer-banner';

/** How a machine's state reads in the composer's banner stack. */
export function connectionBannerTone(state: string): { variant: ComposerBannerVariant; priority: ComposerBannerPriority } {
  if (state === 'failed') return { variant: 'error', priority: 'urgent' };
  if (state === 'connecting') return { variant: 'default', priority: 'activity' };
  return { variant: 'warning', priority: 'urgent' };
}

/** Page-level machine status floats over the page. Independently owned chat
 * panes retain their inline recovery controls rather than opening extra dialogs;
 * a chat's composer shows them as a banner in its stack. */
export function SpaceConnectionSurface({ presentation, suppressed = false, state, title, description, icon, actions, children, onDismiss }: {
  presentation: 'inline' | 'dialog' | 'banner';
  suppressed?: boolean;
  state: string;
  title: string;
  description: string;
  icon: ReactNode;
  actions: ReactNode;
  children: ReactNode;
  onDismiss?: () => void;
}) {
  const { t } = useTranslation('common');
  const [open, setOpen] = useState(!suppressed);
  useEffect(() => {
    // An explicit switch/authentication dialog takes over this attempt. Closing
    // it must not reveal another copy of the same failure underneath it.
    if (suppressed) setOpen(false);
  }, [suppressed]);

  const dismiss = () => { setOpen(false); onDismiss?.(); };
  if (presentation === 'dialog') return <Dialog open={open && !suppressed} modal={false} onOpenChange={next => {
    if (!next) dismiss();
  }}>
    <DialogContent data-space-connection={state} data-space-status-dialog data-space-progress="true"
      className="flex max-h-[calc(100dvh-3rem)] w-[calc(100vw-2rem)] max-w-lg flex-col gap-4 overflow-y-auto motion-reduce:animate-none"
      onOpenAutoFocus={event => event.preventDefault()}
      onCloseAutoFocus={event => event.preventDefault()}
      onPointerDownOutside={event => event.preventDefault()}>
      <DialogHeader className="pr-6 text-left">
        <div className="flex min-w-0 items-center gap-2 text-muted-foreground [&>svg]:size-4 [&>svg]:shrink-0">
          {icon}<DialogTitle className="wrap-break-word text-foreground">{title}</DialogTitle>
        </div>
        <DialogDescription className="wrap-break-word">{description}</DialogDescription>
      </DialogHeader>
      {children}
      <DialogFooter className="flex-wrap gap-2 sm:space-x-0">
        <Button variant="ghost" onClick={dismiss}>{t('close')}</Button>
        {actions}
      </DialogFooter>
    </DialogContent>
  </Dialog>;

  if (presentation === 'banner') {
    const tone = connectionBannerTone(state);
    return <ComposerBanner data-space-connection={state} variant={tone.variant} priority={tone.priority}
      icon={icon} title={title} actions={actions}
      footer={<div className="min-w-0 px-3 pb-2 empty:hidden">{children}</div>}>
      {description}
    </ComposerBanner>;
  }

  return <Alert role="status" aria-live="polite" data-space-connection={state} className="shrink-0 px-3 py-2.5">
    {icon}
    <div className="col-start-2 flex min-w-0 flex-col gap-2">
      <div className="flex min-w-0 flex-wrap items-center gap-2">
        <div className="min-w-0 flex-1 basis-40">
          <AlertTitle className="wrap-break-word">{title}</AlertTitle>
          <AlertDescription className="text-muted-foreground">{description}</AlertDescription>
        </div>
        <div className="flex shrink-0 items-center gap-1">{actions}</div>
      </div>
      {children}
    </div>
  </Alert>;
}
