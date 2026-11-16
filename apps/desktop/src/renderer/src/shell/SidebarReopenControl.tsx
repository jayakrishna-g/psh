/**
 * SidebarReopenControl — placed at the start of a content top bar.
 *
 * The sidebar collapses fully off-canvas (it disappears), so its in-sidebar
 * collapse button goes with it. This surfaces a button to bring it back, shown
 * ONLY while the sidebar is collapsed. On macOS it also reserves space for the
 * window traffic lights, which sit over the content's top-left once the sidebar
 * is gone.
 */

import { cn } from '@/lib/utils';
import { useTranslation } from 'react-i18next';
import { getElectronAPI } from '@/lib/rpc';
import { useIsFullScreen } from '@/providers/host-state-provider';
import { shouldUseCustomTitleBar } from './custom-title-bar';
import { SidebarTrigger, useSidebar } from '@/ui/sidebar';

export function SidebarReopenControl({ className }: { className?: string }) {
  const { t } = useTranslation('sidebar');
  const { state } = useSidebar();
  const isFullScreen = useIsFullScreen();

  // Only when the sidebar is fully collapsed (off-canvas).
  if (state !== 'collapsed') return null;

  const showTrafficLightSpacer =
    getElectronAPI().platform === 'darwin' && !shouldUseCustomTitleBar() && !isFullScreen;

  return (
    <div className={cn('flex shrink-0 items-center gap-1', className)}>
      {showTrafficLightSpacer && <div aria-hidden className="traffic-light" />}
      <SidebarTrigger title={t('open_sidebar')} className="text-sm [&_svg]:size-[1em]" />
    </div>
  );
}
