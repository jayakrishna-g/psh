import { useNavigate } from '@tanstack/react-router';
import { useTranslation } from 'react-i18next';
import { ChevronUp, Settings2 } from 'lucide-react';
import { useActiveSpace } from '@/providers/space-provider';
import { Button } from '@/ui/button';
import { Separator } from '@/ui/separator';
import {
  DropdownMenu, DropdownMenuContent, DropdownMenuGroup, DropdownMenuItem,
  DropdownMenuLabel, DropdownMenuTrigger,
} from '@/ui/dropdown-menu';

/** Navigation only: integration credentials and verification live in Settings. */
export function GitlabAccountFooter() {
  const { activeSpace } = useActiveSpace();
  const navigate = useNavigate();
  const { t } = useTranslation('settings');
  return <>
    <Separator />
    <div className="shrink-0 p-2">
      <DropdownMenu key={activeSpace.id}>
        <DropdownMenuTrigger
          render={
            <Button variant="ghost" size="sm" className="w-full justify-start"
              aria-label={t('integration_menu_label', { name: activeSpace.name })} />
          }
        >
          <Settings2 data-icon="inline-start" />
          {t('integrations')}
          <ChevronUp data-icon="inline-end" className="ml-auto" />
        </DropdownMenuTrigger>
        <DropdownMenuContent side="top" align="start" className="w-56">
          <DropdownMenuGroup>
            <DropdownMenuLabel className="truncate">{activeSpace.name}</DropdownMenuLabel>
            <DropdownMenuItem onSelect={() => void navigate({ to: '/settings', search: { section: 'integrations' } })}>
              GitLab
            </DropdownMenuItem>
          </DropdownMenuGroup>
        </DropdownMenuContent>
      </DropdownMenu>
    </div>
  </>;
}
