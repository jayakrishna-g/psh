import { useTranslation } from 'react-i18next';
import { PanelRightClose, PanelRightOpen } from 'lucide-react';
import { IconButton } from '@/ui/icon-button';
import { cn } from '@/lib/utils';
import { useSecondarySidebarStore } from './secondary-sidebar-store';

/**
 * Puts the navigator column out or away, as VS Code's "Toggle Secondary Side
 * Bar": pressed while it shows, on every tab, one choice on this machine.
 */
export function NavigatorToggleButton() {
  const { t } = useTranslation('chat');
  const open = useSecondarySidebarStore((state) => state.open);
  const setOpen = useSecondarySidebarStore((state) => state.setOpen);
  const label = t(open ? 'hide_navigator' : 'show_navigator');
  // Outline, like the strip's other icons; the arrow says which way it goes.
  const Icon = open ? PanelRightClose : PanelRightOpen;
  return (
    <IconButton
      icon={Icon}
      label={label}
      tooltip={label}
      size="icon-xs"
      className={cn('text-muted-foreground', open && 'text-foreground')}
      aria-pressed={open}
      onClick={() => setOpen(!open)}
      data-navigator-toggle
    />
  );
}
