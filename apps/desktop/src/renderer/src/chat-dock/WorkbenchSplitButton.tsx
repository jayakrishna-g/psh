import type { IDockviewHeaderActionsProps } from 'dockview';
import { useTranslation } from 'react-i18next';
import { Columns2Icon } from 'lucide-react';
import { Button } from '@/ui/button';
import {
  Tooltip,
  TooltipContent,
  TooltipProvider,
  TooltipTrigger,
} from '@/ui/tooltip';
import { splitWorkbenchGroup } from './dock-actions';
import { usePaneFullScreen } from './pane-full-screen';

/**
 * A full-screen workbench group's split, at the right end of its tab strip as
 * VS Code has it: the group splits in half, the new half opening onto the New
 * tab chooser.
 */
export function WorkbenchSplitButton({ group, panels, activePanel }: IDockviewHeaderActionsProps) {
  const { t } = useTranslation('chat');
  const tabPaneId = (activePanel ?? panels[0])?.params?.paneId;
  const paneId = typeof tabPaneId === 'string' ? tabPaneId : null;
  const fullScreen = usePaneFullScreen(paneId);
  if (!paneId || !fullScreen) return null;
  return (
    <TooltipProvider delayDuration={350}>
      <Tooltip>
        <TooltipTrigger
          render={
            <Button
              variant="ghost"
              size="icon-xs"
              className="shrink-0 text-muted-foreground"
              aria-label={t('split_right')}
              onClick={() => splitWorkbenchGroup(paneId, group)}
              data-workbench-split
            />
          }
        >
          <Columns2Icon size="1em" aria-hidden />
        </TooltipTrigger>
        <TooltipContent>{t('split_right')}</TooltipContent>
      </Tooltip>
    </TooltipProvider>
  );
}
