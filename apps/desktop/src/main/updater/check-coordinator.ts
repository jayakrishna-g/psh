export type UpdateCheckAttempt = {
  userInitiated: boolean;
};

type ActiveUpdateCheck = {
  userInitiated: boolean;
  terminalSent: boolean;
  promise: Promise<void>;
};

type RunUpdateCheckOptions = {
  userInitiated: boolean;
  execute: () => Promise<unknown>;
  onFailure: (error: unknown, attempt: UpdateCheckAttempt) => void;
  onMissingTerminal: (attempt: UpdateCheckAttempt) => void;
};

/**
 * Owns one updater check from start through a terminal renderer transition.
 *
 * Electron Updater emits lifecycle events separately from the promise returned
 * by checkForUpdates(). This coordinator keeps those two signals tied to the
 * same attempt, promotes a joined manual request, and prevents a rejected or
 * stalled check from leaving the renderer in `checking` forever.
 */
export class UpdateCheckCoordinator {
  private active: ActiveUpdateCheck | null = null;

  constructor(private readonly timeoutMs: number) {}

  get inProgress(): boolean {
    return this.active !== null;
  }

  get currentUserInitiated(): boolean {
    return this.active?.userInitiated ?? false;
  }

  /**
   * Claim the terminal transition for the current check.
   *
   * Event handlers call this before publishing available/not-available/error.
   * Returning null means the check already reached a terminal state.
   */
  finishTerminal(): UpdateCheckAttempt | null {
    if (!this.active || this.active.terminalSent) return null;
    this.active.terminalSent = true;
    return this.snapshot(this.active);
  }

  run(options: RunUpdateCheckOptions): Promise<void> {
    if (this.active) {
      if (options.userInitiated) {
        this.active.userInitiated = true;
      }
      return this.active.promise;
    }

    const active: ActiveUpdateCheck = {
      userInitiated: options.userInitiated,
      terminalSent: false,
      promise: Promise.resolve(),
    };
    this.active = active;

    const pending = this.executeWithTimeout(options.execute)
      .then(() => {
        if (active.terminalSent) return;
        active.terminalSent = true;
        options.onMissingTerminal(this.snapshot(active));
      })
      .catch((error: unknown) => {
        if (!active.terminalSent) {
          active.terminalSent = true;
          options.onFailure(error, this.snapshot(active));
        }
        throw error;
      })
      .finally(() => {
        if (this.active === active) {
          this.active = null;
        }
      });

    active.promise = pending;
    return pending;
  }

  private executeWithTimeout(execute: () => Promise<unknown>): Promise<void> {
    let timer: ReturnType<typeof setTimeout> | null = null;
    const execution = Promise.resolve().then(execute);
    const timeout = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => {
        reject(new Error(`Update check timed out after ${this.timeoutMs}ms`));
      }, this.timeoutMs);
    });

    return Promise.race([execution, timeout])
      .then(() => undefined)
      .finally(() => {
        if (timer) clearTimeout(timer);
      });
  }

  private snapshot(active: ActiveUpdateCheck): UpdateCheckAttempt {
    return { userInitiated: active.userInitiated };
  }
}
