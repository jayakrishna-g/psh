import { createRootRoute, Outlet } from '@tanstack/react-router';
import { TooltipProvider } from '@/ui/tooltip';
import { NotFound, ErrorFallback } from './-_shared';
import { DesktopTitleBar } from '@/shell/DesktopTitleBar';
import { shouldUseCustomTitleBar } from '@/shell/custom-title-bar';
import { DesktopTitleBarSlotProvider } from '@/shell/desktop-titlebar-slot';
import { getElectronAPI } from '@/lib/rpc';
import { AppMenuBridge } from '@/shell/AppMenuBridge';
import { AppChromeThemeBridge } from '@/shell/AppChromeThemeBridge';

export const Route = createRootRoute({
  component: function RootComponent() {
    const isAuxiliaryWindow = getElectronAPI().windowKind !== 'main';
    const customTitleBar = shouldUseCustomTitleBar();
    return (
      <TooltipProvider delayDuration={300}>
        <DesktopTitleBarSlotProvider>
          <div
            className={isAuxiliaryWindow
              ? 'h-screen min-h-0 bg-transparent text-foreground'
              : `cairnly-app-shell h-screen min-h-0 text-foreground${customTitleBar ? ' custom-titlebar-shell' : ''}`}
          >
            {!isAuxiliaryWindow && <DesktopTitleBar />}
            {!isAuxiliaryWindow && <AppMenuBridge />}
            {/* The main window's app layout mounts its own; the Pet and Ghost
                windows render outside it and follow Appearance through this. */}
            {isAuxiliaryWindow && <AppChromeThemeBridge />}
            <div className="app-content-region h-full min-h-0">
              <Outlet />
            </div>
          </div>
        </DesktopTitleBarSlotProvider>
      </TooltipProvider>
    );
  },
  notFoundComponent: NotFound,
  errorComponent: ({ error, reset }) => <ErrorFallback error={error} reset={reset} />,
});
