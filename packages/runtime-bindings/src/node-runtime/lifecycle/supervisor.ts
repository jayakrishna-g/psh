export type RuntimeLifecycleKind = 'ensure' | 'restart' | 'freshInstall' | 'stop';

type RuntimeLifecycleOperation<T> = {
  kind: RuntimeLifecycleKind;
  promise: Promise<T | void>;
};

const lifecycleRank: Record<RuntimeLifecycleKind, number> = {
  ensure: 0,
  restart: 1,
  freshInstall: 2,
  stop: 3,
};

function canJoin(request: RuntimeLifecycleKind, pending: RuntimeLifecycleKind): boolean {
  // Stop is an ordering barrier. An ensure after it must start a new command;
  // a stop during startup must wait for that command before shutting it down.
  if (request === 'stop' || pending === 'stop') return request === pending;
  return lifecycleRank[request] <= lifecycleRank[pending];
}

export class RuntimeLifecycleQueue<T> {
  private active: RuntimeLifecycleOperation<T> | null = null;
  private queued: RuntimeLifecycleOperation<T> | null = null;

  run(kind: 'stop', fn: () => Promise<void>): Promise<void>;
  run(kind: Exclude<RuntimeLifecycleKind, 'stop'>, fn: () => Promise<T>): Promise<T>;
  async run(kind: RuntimeLifecycleKind, fn: () => Promise<T | void>): Promise<T | void> {
    if (this.queued) {
      if (canJoin(kind, this.queued.kind)) {
        return await this.queued.promise;
      }
      return await this.queue(this.queued.promise, kind, fn).promise;
    }

    if (!this.active) {
      return await this.begin(kind, fn).promise;
    }

    if (canJoin(kind, this.active.kind)) {
      return await this.active.promise;
    }

    return await this.queue(this.active.promise, kind, fn).promise;
  }

  private begin(kind: RuntimeLifecycleKind, fn: () => Promise<T | void>): RuntimeLifecycleOperation<T> {
    const operation: RuntimeLifecycleOperation<T> = {
      kind,
      promise: fn(),
    };
    this.active = operation;
    void operation.promise.then(() => {
      if (this.active === operation) {
        this.active = null;
      }
    }, () => {
      if (this.active === operation) {
        this.active = null;
      }
    });
    return operation;
  }

  private queue(
    previous: Promise<T | void>,
    kind: RuntimeLifecycleKind,
    fn: () => Promise<T | void>,
  ): RuntimeLifecycleOperation<T> {
    const operation: RuntimeLifecycleOperation<T> = {
      kind,
      promise: (async () => {
        try {
          await previous;
        } catch {
          // A stronger queued action is explicit; run it after the safe boundary.
        }
        return await this.begin(kind, fn).promise;
      })(),
    };
    this.queued = operation;
    void operation.promise.then(() => {
      if (this.queued === operation) {
        this.queued = null;
      }
    }, () => {
      if (this.queued === operation) {
        this.queued = null;
      }
    });
    return operation;
  }
}
