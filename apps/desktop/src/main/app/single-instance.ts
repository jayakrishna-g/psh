import { app } from 'electron';

export type SingleInstanceClaim = {
  /** This process holds the lock: it is the app, not a launch handing over to it. */
  primary: boolean;
  /**
   * Deliver second launches that arrived before the lifecycle listened for
   * them. Call right after the lifecycle registers its `second-instance`
   * handler.
   */
  replayEarlySecondInstances(): void;
};

/**
 * Take the single-instance lock at the start of startup, before anything is
 * written to the log: only the instance that will run may start a new launch
 * log (see `log-files.ts`). Call after the app identity is configured — the
 * lock belongs to the user-data folder. Second launches that arrive while the
 * rest of startup runs are kept and replayed rather than missed.
 */
export function claimSingleInstance(): SingleInstanceClaim {
  const primary = app.requestSingleInstanceLock();
  const early: unknown[][] = [];
  const keep = (...args: unknown[]) => {
    early.push(args);
  };
  if (primary) app.on('second-instance', keep);
  return {
    primary,
    replayEarlySecondInstances: () => {
      app.removeListener('second-instance', keep);
      for (const args of early.splice(0)) app.emit('second-instance', ...args);
    },
  };
}
