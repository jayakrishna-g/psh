import { ipcMain } from 'electron';
import { IPC } from '../../../shared/channels.js';
import type {
  DockObservationDockRef,
  DockObservationEvent,
  DockObservedDock,
  DockObservedPanel,
} from '../../../shared/surface-display-types.js';

type DockObservationListener = (event: DockObservationEvent) => void;

export type RendererSurfaceObservationSnapshot = {
  docks: DockObservedDock[];
  observedAt: number;
};

export class RendererSurfaceObserver {
  private readonly docks = new Map<string, DockObservedDock>();
  private readonly listeners = new Set<DockObservationListener>();

  constructor() {
    ipcMain.on(IPC.dockObservationEvent, (_event, event: DockObservationEvent) => {
      this.record(event);
    });
  }

  onEvent(listener: DockObservationListener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  getDock(dockId: string): DockObservedDock | null {
    const dock = this.docks.get(dockId);
    return dock ? cloneDock(dock) : null;
  }

  getDocks(): DockObservedDock[] {
    return Array.from(this.docks.values(), cloneDock);
  }

  getSnapshot(): RendererSurfaceObservationSnapshot {
    return {
      docks: this.getDocks(),
      observedAt: Date.now(),
    };
  }

  getPanels(predicate?: (panel: DockObservedPanel, dock: DockObservedDock) => boolean): DockObservedPanel[] {
    const panels: DockObservedPanel[] = [];
    for (const dock of this.docks.values()) {
      for (const panel of dock.panels) {
        if (!predicate || predicate(panel, dock)) panels.push(clonePanel(panel));
      }
    }
    return panels;
  }

  record(event: DockObservationEvent): void {
    switch (event.type) {
      case 'dockRegistered':
      case 'dockSnapshot':
        this.replaceDock(event.dock);
        break;
      case 'dockDetached':
        this.docks.delete(event.dockId);
        break;
      case 'panelAdded':
        this.upsertDockPanel(event, event.panel, event.activePanelId);
        break;
      case 'panelRemoved':
        this.removeDockPanel(event, event.panelId, event.activePanelId);
        break;
      case 'activePanelChanged':
        this.updateDockActivePanel(event, event.activePanelId);
        break;
      case 'layoutChanged':
        this.updateDockLayout(event, event.panels, event.activePanelId);
        break;
    }

    for (const listener of this.listeners) {
      listener(event);
    }
  }

  private replaceDock(dock: DockObservedDock): void {
    this.docks.set(dock.dockId, cloneDock(dock));
  }

  private ensureDock(ref: DockObservationDockRef): DockObservedDock {
    const existing = this.docks.get(ref.dockId);
    if (existing) {
      existing.kind = ref.kind;
      existing.paneId = ref.paneId ?? existing.paneId;
      existing.workspaceId = ref.workspaceId ?? existing.workspaceId;
      existing.chatId = ref.chatId ?? existing.chatId;
      return existing;
    }
    const dock: DockObservedDock = {
      dockId: ref.dockId,
      kind: ref.kind,
      paneId: ref.paneId,
      workspaceId: ref.workspaceId,
      chatId: ref.chatId,
      activePanelId: null,
      panels: [],
    };
    this.docks.set(ref.dockId, dock);
    return dock;
  }

  private upsertDockPanel(
    ref: DockObservationDockRef,
    panel: DockObservedPanel,
    activePanelId?: string | null,
  ): void {
    const dock = this.ensureDock(ref);
    dock.panels = [
      ...dock.panels.filter((item) => item.id !== panel.id),
      clonePanel(panel),
    ];
    if (activePanelId !== undefined) dock.activePanelId = activePanelId;
    markActivePanels(dock);
  }

  private removeDockPanel(
    ref: DockObservationDockRef,
    panelId: string,
    activePanelId?: string | null,
  ): void {
    const dock = this.ensureDock(ref);
    dock.panels = dock.panels.filter((panel) => panel.id !== panelId);
    if (activePanelId !== undefined) {
      dock.activePanelId = activePanelId;
    } else if (dock.activePanelId === panelId) {
      dock.activePanelId = null;
    }
    markActivePanels(dock);
  }

  private updateDockActivePanel(ref: DockObservationDockRef, activePanelId: string | null): void {
    const dock = this.ensureDock(ref);
    dock.activePanelId = activePanelId;
    markActivePanels(dock);
  }

  private updateDockLayout(
    ref: DockObservationDockRef,
    panels?: DockObservedPanel[],
    activePanelId?: string | null,
  ): void {
    const dock = this.ensureDock(ref);
    if (panels) dock.panels = panels.map(clonePanel);
    if (activePanelId !== undefined) dock.activePanelId = activePanelId;
    markActivePanels(dock);
  }
}

function markActivePanels(dock: DockObservedDock): void {
  dock.panels = dock.panels.map((panel) => ({
    ...panel,
    active: panel.id === dock.activePanelId,
  }));
}

function cloneDock(dock: DockObservedDock): DockObservedDock {
  return {
    ...dock,
    panels: dock.panels.map(clonePanel),
  };
}

function clonePanel(panel: DockObservedPanel): DockObservedPanel {
  return {
    ...panel,
    params: panel.params ? { ...panel.params } : undefined,
  };
}
