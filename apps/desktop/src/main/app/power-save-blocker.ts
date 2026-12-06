export type PowerSaveBlockerApi = {
  start(type: 'prevent-app-suspension'): number;
  stop(id: number): void;
  isStarted(id: number): boolean;
};

export type PowerSaveBlockerStartResult = {
  id: number;
  started: boolean;
};

export const RUNTIME_ACTIVITY_FAILURE_GRACE_MS = 30_000;

/** Low-level idempotent wrapper around Electron's power-save blocker. */
export class AppPowerSaveBlocker {
  private blockerId: number | null = null;

  constructor(private readonly api: PowerSaveBlockerApi) {}

  start(): PowerSaveBlockerStartResult {
    if (this.blockerId !== null && this.api.isStarted(this.blockerId)) {
      return { id: this.blockerId, started: false };
    }

    this.blockerId = this.api.start('prevent-app-suspension');
    return { id: this.blockerId, started: true };
  }

  stop(): number | null {
    const id = this.blockerId;
    if (id === null) return null;

    if (this.api.isStarted(id)) {
      this.api.stop(id);
    }
    this.blockerId = null;
    return id;
  }
}

/**
 * Keep the runtime schedulable only while Cairnly has a window open or the local
 * runtime reports active work. A login-started tray host must not keep an idle
 * machine awake forever.
 */
export class RuntimePowerPolicy {
  private windowOpen = false;
  private auxiliaryWindowOpen = false;
  private runtimeActive = false;
  private runtimeActiveConfirmedAt: number | null = null;

  constructor(private readonly blocker: AppPowerSaveBlocker) {}

  setWindowOpen(open: boolean): void {
    this.windowOpen = open;
    this.sync();
  }

  setAuxiliaryWindowOpen(open: boolean): void {
    this.auxiliaryWindowOpen = open;
    this.sync();
  }

  setRuntimeActive(active: boolean): void {
    this.setRuntimeActivityObservation(active);
  }

  setRuntimeActivityObservation(active: boolean | null, now = Date.now()): void {
    if (active === null) {
      const confirmationIsFresh = this.runtimeActiveConfirmedAt !== null
        && now - this.runtimeActiveConfirmedAt < RUNTIME_ACTIVITY_FAILURE_GRACE_MS;
      if (confirmationIsFresh) return;
      this.runtimeActive = false;
      this.runtimeActiveConfirmedAt = null;
      this.sync();
      return;
    }

    this.runtimeActive = active;
    this.runtimeActiveConfirmedAt = active ? now : null;
    this.sync();
  }

  stop(): number | null {
    this.windowOpen = false;
    this.auxiliaryWindowOpen = false;
    this.runtimeActive = false;
    this.runtimeActiveConfirmedAt = null;
    return this.blocker.stop();
  }

  private sync(): void {
    if (this.windowOpen || this.auxiliaryWindowOpen || this.runtimeActive) {
      this.blocker.start();
    } else {
      this.blocker.stop();
    }
  }
}
