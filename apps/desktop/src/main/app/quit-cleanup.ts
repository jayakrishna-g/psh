export class QuitCleanupCoordinator {
  private started = false;
  private complete = false;
  private inFlight: Promise<void> | null = null;

  constructor(
    private readonly cleanup: () => Promise<void> | void,
    private readonly onError: (error: unknown) => void,
  ) {}

  hasStarted(): boolean {
    return this.started;
  }

  isComplete(): boolean {
    return this.complete;
  }

  run(): Promise<void> {
    if (this.inFlight) return this.inFlight;
    this.started = true;
    this.inFlight = Promise.resolve()
      .then(() => this.cleanup())
      .catch((error) => {
        this.onError(error);
      });
    return this.inFlight;
  }

  markComplete(): void {
    this.complete = true;
  }

  reset(): void {
    this.started = false;
    this.complete = false;
    this.inFlight = null;
  }
}
