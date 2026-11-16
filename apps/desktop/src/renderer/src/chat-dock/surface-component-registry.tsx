import type { ComponentType } from 'react';
import type { IDockviewPanelProps } from 'dockview';
import type {
  DockPaneToolId,
  DockSurfacePanelParams,
} from '@shared/surface-display-types';
import {
  MINI_DOCK_SURFACE_COMPONENT_IDS,
  paneToolIdForPanelId,
  surfaceComponentIdForPanelId,
} from './tool-panels';

export type SurfaceDockviewComponent = ComponentType<IDockviewPanelProps<DockSurfacePanelParams>>;
export type SurfaceIconComponent = ComponentType<{ className?: string }>;

/**
 * Optional native-surface teardown, invoked when the panel is removed.
 *
 * `chatId` is here because a native view's key is scoped by chat, not pane (see
 * `nativeBrowserId`) — teardown has to name the same view the panel registered.
 */
export type SurfacePanelRemovalContext = { paneId: string; chatId: string; panelId: string };

export type SurfaceComponentRegistration = {
  component?: SurfaceDockviewComponent;
  icon?: SurfaceIconComponent;
  restorable?: boolean;
  usesFavicon?: boolean;
  onRemovePanel?: (context: SurfacePanelRemovalContext) => void;
};

const registrations = new Map<string, SurfaceComponentRegistration>();

export function registerSurfaceComponent(
  componentId: string,
  registration: SurfaceComponentRegistration,
): void {
  registrations.set(componentId, {
    ...registrations.get(componentId),
    ...registration,
  });
}

export function getSurfaceIcon(componentId: string): SurfaceIconComponent | undefined {
  return registrations.get(componentId)?.icon;
}

export function surfaceUsesFavicon(componentId: string): boolean {
  return registrations.get(componentId)?.usesFavicon === true;
}

export function isSurfaceRestorable(componentId: string): boolean {
  return registrations.get(componentId)?.restorable !== false;
}

/**
 * Notify a surface that its panel was removed from the dock, so native-view
 * kinds (e.g. the browser's WebContentsView) can tear down. Keeps the generic
 * dock free of surface-specific cleanup branches.
 */
export function notifySurfacePanelRemoved(
  paneId: string,
  chatId: string,
  panelId: string,
): void {
  const componentId = surfaceComponentIdForPanelId(panelId);
  if (!componentId) return;
  registrations.get(componentId)?.onRemovePanel?.({ paneId, chatId, panelId });
}

export function getMiniDockSurfaceComponentIdForPanelId(panelId: string): string | null {
  return surfaceComponentIdForPanelId(panelId);
}

export function paneToolIdForSurfacePanelId(panelId: string): DockPaneToolId | null {
  return paneToolIdForPanelId(panelId);
}

function MissingSurfacePanel(props: IDockviewPanelProps<DockSurfacePanelParams>) {
  return (
    <div className="flex h-full items-center justify-center p-4 text-center text-xs text-muted-foreground">
      Unknown surface: {props.api.component}
    </div>
  );
}

export function SurfaceDockviewPanel(props: IDockviewPanelProps<DockSurfacePanelParams>) {
  const Component = registrations.get(props.api.component)?.component;
  return Component ? <Component {...props} /> : <MissingSurfacePanel {...props} />;
}

export function createMiniDockComponents(
  chatComponent: SurfaceDockviewComponent,
): Record<string, SurfaceDockviewComponent> {
  return {
    chat: chatComponent,
    ...Object.fromEntries(
      MINI_DOCK_SURFACE_COMPONENT_IDS.map((componentId) => [
        componentId,
        SurfaceDockviewPanel,
      ]),
    ),
  };
}
