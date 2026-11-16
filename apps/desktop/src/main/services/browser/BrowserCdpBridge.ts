type CdpCommandParams = Record<string, unknown>;

type CdpDebuggerListener = (event: unknown, method: string, params: unknown) => void;

type CdpDebugger = {
  attach(protocolVersion?: string): void;
  detach(): void;
  isAttached(): boolean;
  sendCommand(method: string, commandParams?: CdpCommandParams): Promise<unknown>;
  on(event: 'message', listener: CdpDebuggerListener): void;
  removeListener(event: 'message', listener: CdpDebuggerListener): void;
};

export type DebuggableWebContents = {
  isDestroyed(): boolean;
  debugger: CdpDebugger;
};

export type CdpEventListener = (params: unknown) => void;

export class BrowserCdpBridge {
  /**
   * Per-webContents fan-out for protocol events.
   *
   * Electron surfaces the whole protocol through a single `message` listener, so
   * subscriptions are demultiplexed by method here rather than having every
   * caller attach its own listener and filter. A `WeakMap` so a closed view's
   * subscriptions cannot keep it alive.
   */
  private readonly subscriptions = new WeakMap<
    DebuggableWebContents,
    { dispatch: CdpDebuggerListener; byMethod: Map<string, Set<CdpEventListener>> }
  >();

  async sendCommand(
    webContents: DebuggableWebContents,
    method: string,
    params: CdpCommandParams = {},
  ): Promise<unknown> {
    if (webContents.isDestroyed()) {
      throw new Error('Browser webContents is destroyed.');
    }
    this.ensureAttached(webContents);
    return await webContents.debugger.sendCommand(method, params);
  }

  /**
   * Listen for a protocol event, e.g. `Page.javascriptDialogOpening`.
   *
   * Returns an unsubscribe. Enabling the domain is still the caller's job — a
   * listener on its own receives nothing.
   */
  onEvent(
    webContents: DebuggableWebContents,
    method: string,
    listener: CdpEventListener,
  ): () => void {
    this.ensureAttached(webContents);
    let entry = this.subscriptions.get(webContents);
    if (!entry) {
      const byMethod = new Map<string, Set<CdpEventListener>>();
      const dispatch: CdpDebuggerListener = (_event, incoming, params) => {
        const listeners = byMethod.get(incoming);
        if (!listeners) return;
        for (const notify of Array.from(listeners)) {
          try {
            notify(params);
          } catch {
            // One throwing listener must not stop the rest.
          }
        }
      };
      entry = { dispatch, byMethod };
      this.subscriptions.set(webContents, entry);
      webContents.debugger.on('message', dispatch);
    }
    const listeners = entry.byMethod.get(method) ?? new Set<CdpEventListener>();
    listeners.add(listener);
    entry.byMethod.set(method, listeners);
    return () => {
      this.subscriptions.get(webContents)?.byMethod.get(method)?.delete(listener);
    };
  }

  detach(webContents: DebuggableWebContents): void {
    const entry = this.subscriptions.get(webContents);
    if (entry) {
      this.subscriptions.delete(webContents);
      try {
        webContents.debugger.removeListener('message', entry.dispatch);
      } catch {
        // Already torn down.
      }
    }
    try {
      if (webContents.debugger.isAttached()) {
        webContents.debugger.detach();
      }
    } catch {
      // The WebContents may be closing; debugger teardown is best effort.
    }
  }

  private ensureAttached(webContents: DebuggableWebContents): void {
    if (webContents.debugger.isAttached()) return;
    webContents.debugger.attach('1.3');
  }
}
