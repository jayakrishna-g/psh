export type WorkspaceOpenRequest = {
  requestedPath: string;
  source: string;
};

export type WorkspaceOpenControllerDeps = {
  resolveDirectory(requestedPath: string): Promise<string>;
  showWindow(): void;
  rememberFolder(workspacePath: string): void;
  getPendingPath(): string | null;
  setPendingPath(workspacePath: string | null): void;
  initializeWorkspace(workspacePath: string): Promise<{ workspaceId: string }>;
  navigateToWorkspace(workspaceId: string, source: string): void;
  reportFailure(requestedPath: string, error: unknown): void;
  isShuttingDown(): boolean;
};

/**
 * Serializes workspace requests arriving from argv, URL protocols, and file
 * managers. The controller is independent of Electron's event emitter so its
 * queue, durability, and failure behavior can be exercised directly.
 */
export class WorkspaceOpenController {
  private ready = false;
  private drainPromise: Promise<void> | null = null;
  private readonly queuedRequests: WorkspaceOpenRequest[] = [];
  private readonly scheduledPaths = new Set<string>();

  constructor(private readonly deps: WorkspaceOpenControllerDeps) {}

  enqueue(requestedPath: string, source: string): boolean {
    if (!requestedPath.trim() || this.scheduledPaths.has(requestedPath)) return false;
    this.scheduledPaths.add(requestedPath);
    this.queuedRequests.push({ requestedPath, source });
    this.startDrain();
    return true;
  }

  setReady(): void {
    this.ready = true;
    this.startDrain();
  }

  hasPendingRequests(): boolean {
    return this.queuedRequests.length > 0 || this.drainPromise !== null;
  }

  isReady(): boolean {
    return this.ready;
  }

  async waitForIdle(): Promise<void> {
    while (this.drainPromise) await this.drainPromise;
  }

  private discardQueuedRequests(): void {
    for (const request of this.queuedRequests.splice(0)) {
      this.scheduledPaths.delete(request.requestedPath);
    }
  }

  private startDrain(): void {
    if (!this.ready || this.drainPromise || this.queuedRequests.length === 0) return;
    if (this.deps.isShuttingDown()) {
      this.discardQueuedRequests();
      return;
    }

    this.drainPromise = this.drain().finally(() => {
      this.drainPromise = null;
      if (this.deps.isShuttingDown()) {
        this.discardQueuedRequests();
      } else if (this.queuedRequests.length > 0) {
        this.startDrain();
      }
    });
  }

  private async drain(): Promise<void> {
    while (this.queuedRequests.length > 0) {
      if (this.deps.isShuttingDown()) {
        this.discardQueuedRequests();
        return;
      }

      const request = this.queuedRequests.shift();
      if (!request) continue;
      this.deps.showWindow();
      try {
        const workspacePath = await this.deps.resolveDirectory(request.requestedPath);
        this.deps.rememberFolder(workspacePath);
        this.deps.setPendingPath(workspacePath);
        const { workspaceId } = await this.deps.initializeWorkspace(workspacePath);
        if (this.deps.getPendingPath() === workspacePath) {
          this.deps.setPendingPath(null);
          this.deps.navigateToWorkspace(workspaceId, request.source);
        }
      } catch (error) {
        this.deps.reportFailure(request.requestedPath, error);
      } finally {
        this.scheduledPaths.delete(request.requestedPath);
      }
    }
  }
}
