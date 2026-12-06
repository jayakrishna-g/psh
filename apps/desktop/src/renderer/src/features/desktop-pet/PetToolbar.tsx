import { useTranslation } from 'react-i18next';
import { Bell, SquarePen } from 'lucide-react';
import { Button } from '@/ui/button';
import { Badge } from '@/ui/badge';
import { Separator } from '@/ui/separator';
import { MENU_SURFACE_CLASS } from '@/ui/menu-surface';
import { cn } from '@/lib/utils';
import { memo } from 'react';

export const PetToolbar = memo(function PetToolbar({ notificationCount, notificationsOpen, onOpenChat, onNotifications }: {
  notificationCount: number;
  notificationsOpen: boolean;
  onOpenChat: () => void;
  onNotifications: () => void;
}) {
  const { t } = useTranslation('settings');
  const notificationsLabel = notificationCount > 0
    ? t('pet_notifications_count', { count: notificationCount }) : t('pet_notifications');
  return <div className={cn(MENU_SURFACE_CLASS, 'cairnling-hover-bar rounded-full')} role="group" aria-label={t('pet_actions')}>
      <Button type="button" variant="ghost" size="icon" aria-label={t('pet_start_chat')}
        title={t('pet_start_chat')} onClick={onOpenChat}><SquarePen data-icon aria-hidden /></Button>
      <Separator orientation="vertical" />
      <Button type="button" variant="ghost" size="icon" className="relative" aria-label={notificationsLabel}
        title={notificationsLabel} aria-haspopup="dialog" aria-expanded={notificationsOpen} onClick={onNotifications}>
        <Bell data-icon aria-hidden />
        {notificationCount > 0 && <Badge variant="destructive" className="absolute -right-1 -top-1 rounded-full px-1 py-0 text-2xs" aria-hidden>
          {notificationCount > 99 ? '99+' : notificationCount}
        </Badge>}
      </Button>
  </div>;
});
