import type { IDockviewHeaderActionsProps } from 'dockview';
import { useTranslation } from 'react-i18next';
import { PlusIcon } from 'lucide-react';
import { Button } from '@/ui/button';
import {
  Tooltip,
  TooltipContent,
  TooltipProvider,
  TooltipTrigger,
} from '@/ui/tooltip';
import { openNewMiniDockPanel } from './dock-actions';
import { TabStripScrollRightArrow } from './TabStripScrollArrows';

/**
 * Dockview's left action slot follows the tabs, before the draggable empty
 * space. The overflow "scroll right" chevron rides first (it belongs to the
 * strip edge), then the `+` shortcut to a fresh chooser in the same group.
 */
export function WorkbenchGroupActions(props: IDockviewHeaderActionsProps) {
  const { t } = useTranslation('chat');
  const { group } = props;
  return (
    <div
      className="flex h-full items-center px-1"
      data-workbench-group-actions={group.id}
    >
      <TabStripScrollRightArrow {...props} />
      <TooltipProvider delayDuration={350}>
        <Tooltip>
          <TooltipTrigger
            render={
              <Button
                variant="ghost"
                size="icon-xs"
                aria-label={t('new_tab')}
                onClick={() => {
                  const paneId = (group.activePanel ?? group.panels[0])?.params
                    ?.paneId;
                  if (typeof paneId === 'string')
                    openNewMiniDockPanel(paneId, group);
                }}
              />
            }
          >
            <PlusIcon size="1em" aria-hidden />
          </TooltipTrigger>
          <TooltipContent>{t('new_tab')}</TooltipContent>
        </Tooltip>
      </TooltipProvider>
    </div>
  );
}
