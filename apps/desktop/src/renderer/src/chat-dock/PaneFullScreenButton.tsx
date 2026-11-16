import { MaximizeIcon, MinimizeIcon } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { cn } from '@/lib/utils';
import { Button } from '@/ui/button';
import { togglePaneFullScreen, usePaneFullScreen } from './pane-full-screen';

/**
 * The top bar's full-screen toggle for a pane, a segment of the chip that
 * holds the side bar toggle. It reads the pane's state itself: the custom
 * title bar renders it outside the pane's tree, out of reach of its context.
 */
export function PaneFullScreenButton({ paneId, className }: { paneId: string; className?: string }) {
  const { t } = useTranslation('chat');
  const fullScreen = usePaneFullScreen(paneId);
  const label = t(fullScreen ? 'exit_full_screen' : 'full_screen');
  return (
    <Button
      variant="ghost"
      size="icon"
      className={cn('h-full w-6 rounded-none [&_svg]:size-3.5', className)}
      onClick={() => togglePaneFullScreen(paneId)}
      title={label}
      aria-label={label}
      data-pane-full-screen={fullScreen || undefined}
    >
      {fullScreen ? <MinimizeIcon className="h-4 w-4" /> : <MaximizeIcon className="h-4 w-4" />}
    </Button>
  );
}
