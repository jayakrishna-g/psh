import { useEffect, useState } from 'react';
import type { MouseEvent } from 'react';
import { useRouter } from '@tanstack/react-router';
import { ArrowLeft, ArrowRight, Copy, Minus, PanelLeft, Search, Square, X } from 'lucide-react';
import { toggleSidebar } from '@/chat-dock/dock-actions';
// The request event, not the palette: the title bar renders in the root route,
// which is in the startup bundle, and the palette (cmdk, file search) is not
// needed there. The app layout mounts it and listens for this request.
import { requestCommandPaletteOpen } from '@/features/command-palette/lib/palette-events';
import { TITLE_BAR_MENUS } from '@shared/app-menu';
import { formatBinding, useShortcuts } from '@/features/settings/lib/shortcuts-store';
import { getElectronAPI } from '@/lib/rpc';
import { DesktopTitleBarSlotTarget, useDesktopTitleBarSlotValue } from './desktop-titlebar-slot';
import { shouldUseCustomTitleBar } from './custom-title-bar';

function handleMenuClick(event: MouseEvent<HTMLButtonElement>, label: string) {
  const rect = event.currentTarget.getBoundingClientRect();
  void getElectronAPI().showWindowMenu(label, rect.left, rect.bottom);
}

export function DesktopTitleBar() {
  const router = useRouter();
  const slot = useDesktopTitleBarSlotValue();
  const shortcuts = useShortcuts();
  // Each control names its shortcut, as the user has bound it.
  const withShortcut = (label: string, action: keyof typeof shortcuts) => `${label} (${formatBinding(shortcuts[action])})`;
  const [historyState, setHistoryState] = useState({
    canGoBack: false,
    canGoForward: false,
  });
  const [isMaximized, setIsMaximized] = useState(false);

  useEffect(() => {
    const update = () => {
      const history = router.history;
      const location = history.location;
      const index = (location.state as { __TSR_index?: number } | null | undefined)?.__TSR_index ?? 0;
      const length = history.length ?? 1;
      setHistoryState({
        canGoBack: index > 0,
        canGoForward: index < length - 1,
      });
    };
    update();
    return router.history.subscribe(update);
  }, [router.history]);

  useEffect(() => {
    let api: ReturnType<typeof getElectronAPI>;
    try {
      api = getElectronAPI();
    } catch {
      return;
    }
    let active = true;
    void api.isWindowMaximized().then((value) => {
      if (active) setIsMaximized(Boolean(value));
    });
    const unsubscribe = api.onWindowMaximizedChange((value) => setIsMaximized(value));
    return () => {
      active = false;
      unsubscribe();
    };
  }, []);

  if (!shouldUseCustomTitleBar()) return null;

  const appTitle = document.title || 'Cairnly';
  const title = slot?.title ?? appTitle;
  const titleLabel = slot?.titleLabel ?? (typeof title === 'string' ? title : appTitle);

  return (
    <div className="desktop-titlebar" role="banner">
      <div className="desktop-titlebar__left">
        <div className="desktop-titlebar__sidebar-actions" aria-label="Sidebar">
          <button
            type="button"
            className="desktop-titlebar__button"
            onClick={() => toggleSidebar()}
            title={withShortcut('Toggle sidebar', 'sidebar.toggle')}
            aria-label="Toggle sidebar"
          >
            <PanelLeft aria-hidden className="desktop-titlebar__icon" />
          </button>
          <button
            type="button"
            className="desktop-titlebar__button"
            onClick={() => requestCommandPaletteOpen()}
            title={withShortcut('Search', 'palette.open')}
            aria-label="Search"
          >
            <Search aria-hidden className="desktop-titlebar__icon" />
          </button>
        </div>
        <div className="desktop-titlebar__navigation" aria-label="Navigation">
          <button
            type="button"
            className="desktop-titlebar__button"
            disabled={!historyState.canGoBack}
            onClick={() => router.history.back()}
            title={withShortcut('Back', 'history.back')}
            aria-label="Back"
          >
            <ArrowLeft aria-hidden className="desktop-titlebar__icon" />
          </button>
          <button
            type="button"
            className="desktop-titlebar__button"
            disabled={!historyState.canGoForward}
            onClick={() => router.history.forward()}
            title={withShortcut('Forward', 'history.forward')}
            aria-label="Forward"
          >
            <ArrowRight aria-hidden className="desktop-titlebar__icon" />
          </button>
        </div>
        <div className="desktop-titlebar__menus" aria-label="Application menu">
          {TITLE_BAR_MENUS.map((label) => (
            <button
              key={label}
              type="button"
              className="desktop-titlebar__menu-button"
              onClick={(event) => handleMenuClick(event, label)}
            >
              {label}
            </button>
          ))}
        </div>
      </div>

      <div className="desktop-titlebar__center" aria-label={titleLabel}>
        {slot?.title == null ? appTitle : null}
        <DesktopTitleBarSlotTarget side="title" />
      </div>

      <div className="desktop-titlebar__right">
        {slot?.right ? (
          <div className="desktop-titlebar__actions"><DesktopTitleBarSlotTarget side="right" /></div>
        ) : null}
        <div className="desktop-titlebar__window-controls" aria-label="Window controls">
          <button
            type="button"
            className="desktop-titlebar__window-button"
            onClick={() => void getElectronAPI().minimizeWindow()}
            title="Minimize"
            aria-label="Minimize"
          >
            <Minus aria-hidden className="desktop-titlebar__icon" />
          </button>
          <button
            type="button"
            className="desktop-titlebar__window-button"
            onClick={() => void getElectronAPI().toggleMaximizeWindow()}
            title={isMaximized ? 'Restore' : 'Maximize'}
            aria-label={isMaximized ? 'Restore' : 'Maximize'}
            aria-pressed={isMaximized}
          >
            {isMaximized ? (
              <Copy aria-hidden className="desktop-titlebar__icon desktop-titlebar__icon--maximize" />
            ) : (
              <Square aria-hidden className="desktop-titlebar__icon desktop-titlebar__icon--maximize" />
            )}
          </button>
          <button
            type="button"
            className="desktop-titlebar__window-button desktop-titlebar__window-button--close"
            onClick={() => void getElectronAPI().closeWindow()}
            title="Close"
            aria-label="Close"
          >
            <X aria-hidden className="desktop-titlebar__icon" />
          </button>
        </div>
      </div>
    </div>
  );
}
