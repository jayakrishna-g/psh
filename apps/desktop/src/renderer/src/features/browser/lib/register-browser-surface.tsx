import { useCallback, useEffect, useState } from 'react';
import type { IDockviewPanelProps } from 'dockview';
import { GlobeIcon } from 'lucide-react';
import {
  registerSurfaceComponent,
} from '@/chat-dock/surface-component-registry';
import type {
  DockSurfacePanelParams,
} from '@shared/surface-display-types';
import { nativeBrowserId } from '@shared/browser-surface-types';
import { patchChatSidePanelState } from '@/chat-dock/conversation-pane-state-store';
import i18n from '@/lib/i18n';
import { getElectronAPI } from '@/lib/rpc';
import { useConversationVisible } from '@/chat-dock/conversation-visibility';
import { BrowserSurfaceHost } from '../components/BrowserSurfaceHost';

type Disposable = { dispose: () => void };

function truncateTabTitle(title: string): string {
  const trimmed = title.trim();
  if (!trimmed) return i18n.t('chat:web_browser');
  const words = trimmed.split(/\s+/).slice(0, 4).join(' ');
  return words.length > 28 ? `${words.slice(0, 27).trimEnd()}...` : words;
}

function isSelectedDockviewPanel(api: IDockviewPanelProps<DockSurfacePanelParams>['api']): boolean {
  return api.group.api.isVisible && api.isVisible && api.group.activePanel?.id === api.id;
}

function BrowserSurfacePanel(props: IDockviewPanelProps<DockSurfacePanelParams>) {
  const conversationVisible = useConversationVisible();
  const { paneId, workspaceId, chatId, browserUrl } = props.params;
  const [surfaceVisible, setSurfaceVisible] = useState(() => isSelectedDockviewPanel(props.api));
  const [layoutRevision, setLayoutRevision] = useState(0);
  // Each tab owns its URL, and it lives in that panel's own params — which
  // dockview serializes with the layout, so a tab reopens where it was left.
  // Deliberately NOT falling back to the chat's last-visited URL: that is shared
  // by every tab in the chat, so a newly opened tab would inherit whatever the
  // previous one happened to be showing instead of starting on the home page.
  // No URL here means a fresh tab, and BrowserPanel opens DEFAULT_URL.
  const initial = browserUrl;

  useEffect(() => {
    const updateSurfaceVisibility = (visible: boolean) => {
      setSurfaceVisible(visible);
      setLayoutRevision((revision) => revision + 1);
    };
    const syncSurfaceVisibility = () => {
      updateSurfaceVisibility(isSelectedDockviewPanel(props.api));
    };
    const visibleDisposable = props.api.onDidVisibilityChange((event) => {
      if (!event.isVisible) {
        updateSurfaceVisibility(false);
        return;
      }
      syncSurfaceVisibility();
    });
    const dimensionsDisposable = props.api.onDidDimensionsChange(syncSurfaceVisibility);
    const locationDisposable = props.api.onDidLocationChange(syncSurfaceVisibility);
    const layoutDisposable = props.containerApi.onDidLayoutChange(syncSurfaceVisibility);
    const activePanelDisposable = props.containerApi.onDidActivePanelChange(syncSurfaceVisibility);
    let groupDisposables: Disposable[] = [];

    const disposeGroupListeners = () => {
      for (const disposable of groupDisposables) disposable.dispose();
      groupDisposables = [];
    };
    const subscribeGroupListeners = () => {
      disposeGroupListeners();
      groupDisposables = [
        props.api.group.api.onDidActivePanelChange(syncSurfaceVisibility),
        props.api.group.api.onDidVisibilityChange((event) => {
          if (!event.isVisible) {
            updateSurfaceVisibility(false);
            return;
          }
          syncSurfaceVisibility();
        }),
        props.api.group.api.onDidDimensionsChange(syncSurfaceVisibility),
      ];
    };
    const groupDisposable = props.api.onDidGroupChange(() => {
      subscribeGroupListeners();
      syncSurfaceVisibility();
    });

    subscribeGroupListeners();
    syncSurfaceVisibility();

    return () => {
      disposeGroupListeners();
      visibleDisposable.dispose();
      dimensionsDisposable.dispose();
      locationDisposable.dispose();
      layoutDisposable.dispose();
      activePanelDisposable.dispose();
      groupDisposable.dispose();
    };
  }, [props.api, props.containerApi]);

  const handleUrlChange = useCallback((url: string) => {
    // This tab's own URL, so it survives a relayout/relaunch (see `initial`).
    props.api.updateParameters({
      ...props.api.getParameters<DockSurfacePanelParams>(),
      browserUrl: url,
    });
    // The chat's last-visited URL. No longer seeds new tabs; kept because the
    // side-panel state store persists it for the chat.
    patchChatSidePanelState(workspaceId, chatId, { browserUrl: url });
  }, [chatId, props.api, workspaceId]);

  const handleTitleChange = useCallback((title: string) => {
    props.api.setTitle(truncateTabTitle(title));
  }, [props.api]);

  const handleFaviconChange = useCallback((favicon: string | null) => {
    props.api.updateParameters({
      ...props.api.getParameters<DockSurfacePanelParams>(),
      favicon: favicon ?? undefined,
    });
  }, [props.api]);

  const handleLoadingChange = useCallback((loading: boolean) => {
    const current = props.api.getParameters<DockSurfacePanelParams>();
    // updateParameters re-renders every panel in the dock, and this fires on
    // each navigation, so only write when the flag actually flips.
    if (Boolean(current.browserLoading) === loading) return;
    props.api.updateParameters({ ...current, browserLoading: loading });
  }, [props.api]);

  return (
    <BrowserSurfaceHost
      browserId={nativeBrowserId(chatId, props.api.id)}
      surfaceId={props.api.id}
      paneId={paneId}
      workspaceId={workspaceId}
      chatId={chatId}
      initialUrl={initial}
      surfaceVisible={conversationVisible && surfaceVisible}
      layoutRevision={layoutRevision}
      onUrlChange={handleUrlChange}
      onTitleChange={handleTitleChange}
      onFaviconChange={handleFaviconChange}
      onLoadingChange={handleLoadingChange}
    />
  );
}

export function registerBrowserSurface(): void {
  registerSurfaceComponent('tool-browser', {
    component: BrowserSurfacePanel,
    icon: GlobeIcon,
    usesFavicon: true,
    onRemovePanel: ({ chatId, panelId }) => {
      try {
        void getElectronAPI()
          .chatBrowserDetach({ browserId: nativeBrowserId(chatId, panelId) })
          .catch(() => {});
      } catch {
        // Non-desktop test shells do not expose the preload bridge.
      }
    },
  });
}
