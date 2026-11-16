import { createContext, useCallback, useContext, useSyncExternalStore, type ReactNode } from 'react';
import type { DockviewPanelApi } from 'dockview';
import { OverlayVisibilityProvider } from '@/ui/overlay-visibility';

const ConversationVisible = createContext(true);

export function ConversationSurfaceVisibility({ visible, children }: { visible: boolean; children: ReactNode }) {
  const parentVisible = useConversationVisible();
  return <ConversationVisible.Provider value={parentVisible && visible}>
    <OverlayVisibilityProvider visible={parentVisible && visible}>{children}</OverlayVisibilityProvider>
  </ConversationVisible.Provider>;
}

/** Recheck after subscribing: Dockview can reveal a panel during layout before
 * effects attach. An outlet without a registered panel is not visible. */
export function useDockviewPanelVisible(
  api: Pick<DockviewPanelApi, 'isVisible' | 'onDidVisibilityChange'> | undefined,
): boolean {
  const subscribe = useCallback((onChange: () => void) => {
    const subscription = api?.onDidVisibilityChange(onChange);
    return () => subscription?.dispose();
  }, [api]);
  const snapshot = useCallback(() => api?.isVisible ?? false, [api]);
  return useSyncExternalStore(subscribe, snapshot, snapshot);
}

/**
 * Hidden outer tabs stay mounted, so their file readers must inherit visibility.
 * Providers nest: a chat tab inside a pane's workbench is visible only while
 * both its tab and the pane are.
 */
export function ConversationVisibilityProvider({ api, children }: {
  api: Pick<DockviewPanelApi, 'isVisible' | 'onDidVisibilityChange'>;
  children: ReactNode;
}) {
  const visible = useDockviewPanelVisible(api);
  return <ConversationSurfaceVisibility visible={visible}>{children}</ConversationSurfaceVisibility>;
}

export function useConversationVisible(): boolean {
  return useContext(ConversationVisible);
}
