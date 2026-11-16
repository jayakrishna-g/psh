import { useMemo } from 'react';
import { useTranslation } from 'react-i18next';
import { MessageCircle, CodeIcon } from 'lucide-react';
import { SegmentedControl, type SegmentedControlOption } from '@/ui/segmented-control';
import { cn } from '@/lib/utils';
import type { DesktopChatMode } from '@/state/preferences-store';

type ChatModeSwitchProps = {
  mode: DesktopChatMode;
  onModeChange: (mode: DesktopChatMode) => void;
  className?: string;
};

export function ChatModeSwitch({ mode, onModeChange, className }: ChatModeSwitchProps) {
  const { t } = useTranslation('sidebar');
  const options = useMemo<readonly SegmentedControlOption<DesktopChatMode>[]>(() => [
    {
      value: 'chat',
      label: (
        <>
          <MessageCircle className="h-3 w-3" />
          <span>{t('chat_mode')}</span>
        </>
      ),
    },
    {
      value: 'code',
      label: (
        <>
          <CodeIcon className="h-3 w-3" />
          <span>{t('code_mode')}</span>
        </>
      ),
    },
  ], [t]);

  return (
    <SegmentedControl
      value={mode}
      options={options}
      onValueChange={onModeChange}
      ariaLabel={t('desktop_mode')}
      className={cn(
        // Light, borderless recessed track; the active pill sits a touch darker.
        'h-7 w-full gap-0.5 rounded-lg border-0 bg-muted/60 p-0.5',
        className,
      )}
      itemClassName={cn(
        'h-6 flex-1 gap-1.5 rounded-md px-2 text-xs font-medium',
        '[&>svg]:size-3.5',
        'text-muted-foreground transition-colors duration-150 motion-reduce:transition-none',
        'hover:bg-hover hover:text-foreground',
        // Active = the shared selected look, like the selected chat row.
        'data-pressed:state-selected data-pressed:text-sidebar-accent-foreground',
      )}
    />
  );
}
