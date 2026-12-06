import { memo, useEffect, useRef, useState } from 'react';
import { Bell, CheckCheck, ChevronRight, CircleHelp, Folder, MessageCircle, X } from 'lucide-react';
import { CoordinatorIcon } from '@/features/manager/coordinator-icon';
import { isManagerChat } from '../../../../shared/chat-route';
import { useTranslation } from 'react-i18next';
import type { PetNotification, PetNotifications } from '@shared/desktop-pet-types';
import { Button } from '@/ui/button';
import { MENU_SURFACE_CLASS } from '@/ui/menu-surface';
import { cn } from '@/lib/utils';
import { settle } from '@/lib/settle';

export const PetNotificationsPanel = memo(function PetNotificationsPanel({ active = true, activityKnown = true, notifications, onOpen, onClose }: {
  active?: boolean;
  activityKnown?: boolean;
  notifications?: PetNotifications;
  onOpen: (row: PetNotification) => Promise<boolean>;
  onClose: () => void;
}) {
  const { t } = useTranslation('settings');
  const close = useRef<HTMLButtonElement>(null);
  const [error, setError] = useState(false);
  const [opening, setOpening] = useState<string | null>(null);
  useEffect(() => { if (active) close.current?.focus({ preventScroll: true }); }, [active]);
  const open = async (row: PetNotification) => {
    if (opening) return;
    setOpening(row.chatId); setError(false);
    const opened = await settle(() => onOpen(row));
    if (!opened.ok || !opened.value) setError(true);
    setOpening(null);
  };
  return <section role="dialog" aria-modal="false" aria-label={t('pet_notifications')}
    className={cn(MENU_SURFACE_CLASS, 'cairnling-notifications')}
    onKeyDown={(event) => { if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); onClose(); } }}>
    <div className="flex items-center gap-2 border-b border-border/60 px-4 py-2">
      <Bell className="size-4" aria-hidden /><h2 className="flex-1 text-sm font-medium">{t('pet_notifications')}</h2>
      <Button ref={close} type="button" variant="ghost" size="icon-sm" aria-label={t('pet_close_notifications')} onClick={onClose}><X data-icon aria-hidden /></Button>
    </div>
    <div className="cairnling-notification-list overflow-y-auto p-2">
      {(!notifications || !activityKnown) && <p role="status" className="p-3 text-sm text-muted-foreground">{t('pet_activity_unavailable')}</p>}
      {notifications && <>
        {(['waiting', 'unread'] as const).filter((section) => activityKnown || notifications[section].length > 0).map((section) => <section key={section} className="mb-2 last:mb-0">
          <h3 className="flex items-center gap-2 px-2 py-2 text-xs font-medium text-muted-foreground">
            {section === 'waiting' ? <CircleHelp className="size-3.5" aria-hidden /> : <CheckCheck className="size-3.5" aria-hidden />}
            {t(section === 'waiting' ? 'pet_waiting_agents' : 'pet_unread_tasks')}
          </h3>
          {notifications[section].length === 0 ? <p className="px-2 pb-3 text-xs text-muted-foreground">{t(section === 'waiting' ? 'pet_no_waiting' : 'pet_no_unread')}</p>
            : notifications[section].map((row) => <Button key={`${row.workspaceId}\0${row.chatId}`} type="button" variant="ghost"
              className="h-auto w-full justify-start gap-3 whitespace-normal px-2 py-3 text-left" disabled={opening !== null}
              onClick={() => void open(row)}>
              <span className="flex min-w-0 flex-1 flex-col items-start gap-1">
                <span className="line-clamp-2 text-sm font-medium">{row.title?.trim() || t('pet_untitled_chat')}</span>
                <span className="flex max-w-full items-center gap-1.5 text-xs font-normal text-muted-foreground">
                  {isManagerChat(row.chatId) ? <CoordinatorIcon className="size-3.5 shrink-0" aria-hidden /> : row.workspaceLabel === null ? <MessageCircle className="size-3.5 shrink-0" aria-hidden /> : <Folder className="size-3.5 shrink-0" aria-hidden />}
                  <span className="truncate">{isManagerChat(row.chatId) ? t('pet_manager_scope') : row.workspaceLabel === null ? t('pet_no_project') : row.workspaceLabel || t('pet_project_unavailable')}</span>
                </span>
              </span><ChevronRight className="size-4 shrink-0 text-muted-foreground" aria-hidden />
            </Button>)}
        </section>)}
      </>}
    </div>
    {error && <p role="alert" className="px-4 py-2 text-xs text-destructive">{t('pet_open_task_failed')}</p>}
  </section>;
});
