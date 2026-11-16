import type { DockviewApi } from 'dockview';
import type {
  DockControlDockKind,
  DockControlPanelKind,
  DockObservationEvent,
  DockObservedDock,
  DockObservedPanel,
} from '@shared/surface-display-types';
import { getElectronAPI } from '@/lib/rpc';
import { getRootDockForPane, getRootDocks } from './root-dock-registry';

type PanelParams = {
  paneId?: string;
  workspaceId?: string;
  chatId?: string;
  attachPtyId?: string;
  terminalName?: string;
  filePath?: string;
  browserUrl?: string;
  favicon?: string;
  gitLoadNonce?: number;
};

type PanelLike = {
  id?: string;
  title?: string;
  component?: string;
  group?: {
    api?: {
      isVisible?: boolean;
    };
  };
  api?: {
    id?: string;
    title?: string;
    component?: string;
    getParameters?: <T>() => T;
  };
};

let nextObservationId = 0;
// Live renderer-owned layout observations, removed on mini-dock detach. This
// includes New Chat's standalone tools, which have no outer root panel.
const miniSnapshots = new Map<string, DockObservedDock>();

export function miniDockIdForPane(paneId: string): string {
  return `mini:${paneId}`;
}

export function observeRootDockSnapshot(): void {
  reportRootSnapshot();
  for (const [paneId, snapshot] of miniSnapshots) reportMiniSnapshot(paneId, snapshot);
}

function reportRootSnapshot(): void {
  const roots = getRootDocks();
  const rootPanels = roots.flatMap(root => buildDockSnapshot('root', 'root', root.api).panels.map(panel => ({
    ...panel, active: root.visible && panel.active, visible: root.visible && panel.visible,
  })));
  const ids = new Set(rootPanels.map(panel => panel.id));
  const standalonePanels: DockObservedPanel[] = [...miniSnapshots].filter(([paneId]) => !ids.has(paneId)).map(([paneId, dock]) => ({
    id: paneId, paneId, kind: 'chat-pane', workspaceId: dock.workspaceId, chatId: dock.chatId,
    active: !roots.some(root => root.visible), visible: true,
  }));
  // Main reconciles browser ownership against this union, not only the visible
  // Space. Hidden panes are alive; only closed/removed panes should be destroyed.
  sendDockObservationEvent({
    type: 'dockSnapshot',
    dock: {
      dockId: 'root', kind: 'root',
      activePanelId: roots.find(root => root.visible)?.api.activePanel?.id ?? standalonePanels.at(-1)?.id ?? null,
      panels: [...rootPanels, ...standalonePanels],
    },
  });
}

export function observeMiniDockSnapshot(
  paneId: string,
  api: DockviewApi,
  params: PanelParams,
): void {
  const snapshot = buildDockSnapshot(miniDockIdForPane(paneId), 'mini', api, {
    paneId, workspaceId: params.workspaceId, chatId: params.chatId,
  });
  miniSnapshots.set(paneId, snapshot);
  reportMiniSnapshot(paneId, snapshot);
  reportRootSnapshot();
}

function reportMiniSnapshot(paneId: string, snapshot: DockObservedDock): void {
  const visible = getRootDockForPane(paneId)?.visible ?? true;
  sendDockObservationEvent({
    type: 'dockSnapshot',
    dock: visible ? snapshot : {
      ...snapshot, activePanelId: null,
      panels: snapshot.panels.map(panel => ({ ...panel, active: false, visible: false })),
    },
  });
}

export function reportRootDockDetached(): void {
  sendDockObservationEvent({
    type: 'dockDetached',
    dockId: 'root',
    kind: 'root',
  });
}

export function reportMiniDockDetached(
  paneId: string,
  params?: Partial<PanelParams>,
): void {
  miniSnapshots.delete(paneId);
  sendDockObservationEvent({
    type: 'dockDetached',
    dockId: miniDockIdForPane(paneId),
    kind: 'mini',
    paneId,
    workspaceId: params?.workspaceId,
    chatId: params?.chatId,
  });
  reportRootSnapshot();
}

export function sendDockObservationEvent(event: DockObservationEvent): void {
  try {
    getElectronAPI().sendDockObservationEvent({
      eventId: event.eventId ?? `dock-observation:${++nextObservationId}`,
      observedAt: event.observedAt ?? Date.now(),
      ...event,
    });
  } catch {
    // Tests and non-desktop renderer shells may not expose the preload bridge.
  }
}

function buildDockSnapshot(
  dockId: string,
  kind: DockControlDockKind,
  api: DockviewApi,
  context: Partial<Pick<DockObservedDock, 'paneId' | 'workspaceId' | 'chatId'>> = {},
): DockObservedDock {
  const activePanelId = api.activePanel?.id ?? null;
  return {
    dockId,
    kind,
    ...context,
    activePanelId,
    panels: Array.from(api.panels).map((panel) => observePanel(panel, activePanelId)),
  };
}

function observePanel(panel: unknown, activePanelId: string | null): DockObservedPanel {
  const like = panel as PanelLike;
  const id = readString(like.id ?? like.api?.id) ?? 'unknown';
  const params = readPanelParams(like);
  return {
    id,
    kind: readPanelKind(like, id),
    title: readString(like.title ?? like.api?.title),
    paneId: readString(params.paneId),
    workspaceId: readString(params.workspaceId),
    chatId: readString(params.chatId),
    active: id === activePanelId,
    visible: like.group?.api?.isVisible,
    params: sanitizeParams(params),
  };
}

function readPanelKind(panel: PanelLike, panelId: string): DockControlPanelKind {
  const component = readString(panel.component ?? panel.api?.component);
  if (component) return component;
  if (panelId === 'chat') return 'chat';
  if (panelId.startsWith('tool-terminal')) return 'tool-terminal';
  if (panelId.startsWith('tool-browser')) return 'tool-browser';
  return panelId;
}

function readPanelParams(panel: PanelLike): PanelParams {
  try {
    return panel.api?.getParameters?.<PanelParams>() ?? {};
  } catch {
    return {};
  }
}

function sanitizeParams(params: PanelParams): Record<string, unknown> {
  const result: Record<string, unknown> = {};
  copyString(result, params, 'paneId');
  copyString(result, params, 'workspaceId');
  copyString(result, params, 'chatId');
  copyString(result, params, 'attachPtyId');
  copyString(result, params, 'terminalName');
  copyString(result, params, 'filePath');
  copyString(result, params, 'browserUrl');
  copyString(result, params, 'favicon');
  if (typeof params.gitLoadNonce === 'number') result.gitLoadNonce = params.gitLoadNonce;
  return result;
}

function copyString(result: Record<string, unknown>, params: PanelParams, key: keyof PanelParams): void {
  const value = params[key];
  if (typeof value === 'string') result[key] = value;
}

function readString(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined;
}
