export type TerminalController = {
  id: string;
  /** A retained or hidden terminal is alive, but not a user-command target. */
  isAvailable: () => boolean;
  clear: () => void;
  copy: () => void;
  paste: () => void;
  selectAll: () => void;
  find: () => void;
  restart: () => void;
  kill: () => void;
};

const controllers = new Map<string, TerminalController>();
let activeTerminalId: string | null = null;

export function registerTerminalController(controller: TerminalController): () => void {
  controllers.set(controller.id, controller);
  if (controller.isAvailable()) activeTerminalId = controller.id;
  return () => {
    if (controllers.get(controller.id) !== controller) return;
    controllers.delete(controller.id);
    if (activeTerminalId === controller.id) {
      activeTerminalId = controllers.keys().next().value ?? null;
    }
  };
}

export function setActiveTerminal(id: string): void {
  if (controllers.get(id)?.isAvailable()) {
    activeTerminalId = id;
  }
}

export function getActiveTerminalController(): TerminalController | null {
  if (activeTerminalId) {
    const active = controllers.get(activeTerminalId);
    if (active?.isAvailable()) return active;
  }
  return [...controllers.values()].find(controller => controller.isAvailable()) ?? null;
}
