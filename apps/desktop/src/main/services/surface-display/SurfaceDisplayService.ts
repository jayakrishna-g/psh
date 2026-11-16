import type {
  DockControlCommandInput,
  DockControlCommandName,
  DockControlResultOf,
  DockObservedDock,
  DockObservedPanel,
} from '../../../shared/surface-display-types.js';
import type {
  RendererSurfaceObservationSnapshot,
  RendererSurfaceObserver,
} from './renderer-surface-observer.js';
import type { RendererSurfaceController } from './renderer-surface-controller.js';

export class SurfaceDisplayService {
  constructor(
    private readonly controller: RendererSurfaceController,
    private readonly observer: RendererSurfaceObserver,
  ) {}

  send<TName extends DockControlCommandName>(
    command: DockControlCommandInput<TName>,
    timeoutMs?: number,
  ): Promise<DockControlResultOf<TName>> {
    return this.controller.send(command, timeoutMs);
  }

  getSnapshot(): RendererSurfaceObservationSnapshot {
    return this.observer.getSnapshot();
  }

  getDock(dockId: string): DockObservedDock | null {
    return this.observer.getDock(dockId);
  }

  getDocks(): DockObservedDock[] {
    return this.observer.getDocks();
  }

  getPanels(predicate?: (panel: DockObservedPanel, dock: DockObservedDock) => boolean): DockObservedPanel[] {
    return this.observer.getPanels(predicate);
  }
}
