import { useTranslation } from 'react-i18next';
import { Activity, FolderKanban, Send, ShieldCheck, type LucideIcon } from 'lucide-react';
import { Button } from '@/ui/button';
import {
  Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle,
} from '@/ui/dialog';
import { CoordinatorAvatar } from './coordinator-avatar';

const POINTS: ReadonlyArray<{ icon: LucideIcon; title: string; body: string }> = [
  { icon: Send, title: 'manager_intro_assign_title', body: 'manager_intro_assign_body' },
  { icon: Activity, title: 'manager_intro_follow_title', body: 'manager_intro_follow_body' },
  { icon: FolderKanban, title: 'manager_intro_organize_title', body: 'manager_intro_organize_body' },
  { icon: ShieldCheck, title: 'manager_intro_hands_off_title', body: 'manager_intro_hands_off_body' },
];

export function CoordinatorIntroDialog({ open, onOpenChange }: { open: boolean; onOpenChange: (open: boolean) => void }) {
  const { t } = useTranslation('chat');
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-md" data-coordinator-intro>
        <DialogHeader className="items-center text-center sm:text-center">
          <CoordinatorAvatar className="mb-2 size-12 rounded-2xl" />
          <DialogTitle>{t('manager_intro_title')}</DialogTitle>
          <DialogDescription>{t('manager_intro_description')}</DialogDescription>
        </DialogHeader>
        <ul className="grid gap-3">
          {POINTS.map(({ icon: Icon, title, body }) => (
            <li key={title} className="flex gap-3">
              <Icon className="mt-0.5 size-4 shrink-0 text-muted-foreground" aria-hidden />
              <div className="min-w-0">
                <p className="text-sm font-medium">{t(title)}</p>
                <p className="text-sm text-muted-foreground">{t(body)}</p>
              </div>
            </li>
          ))}
        </ul>
        <p className="rounded-md bg-muted/60 px-3 py-2 text-xs leading-relaxed text-muted-foreground">
          {t('manager_intro_try')}
        </p>
        <DialogFooter>
          <Button data-coordinator-intro-dismiss onClick={() => onOpenChange(false)}>
            {t('manager_intro_start')}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
