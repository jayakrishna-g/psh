import type { ForwardedKey } from '@shared/forwarded-key';
import { getElectronAPI } from '@/lib/rpc';

/**
 * Keys pressed while a native browser view has focus never reach this
 * document; main relays the ones that belong to the app (see
 * shared/forwarded-key.ts). Replaying them on `window` lets the listeners
 * that handle the real keys handle these too.
 */
export function replayForwardedKey(key: ForwardedKey, target: EventTarget = window): void {
  target.dispatchEvent(new KeyboardEvent(key.type, {
    key: key.key,
    code: key.code,
    ctrlKey: key.ctrlKey,
    metaKey: key.metaKey,
    shiftKey: key.shiftKey,
    altKey: key.altKey,
    bubbles: true,
    cancelable: true,
  }));
}

let installed = false;

export function installForwardedKeyListener(): void {
  if (installed) return;
  installed = true;
  const api = getElectronAPI();
  // Installed while the app boots: a preload older than the renderer (a dev
  // reload before main restarts) must cost only the relay, not the app.
  if (typeof api.onForwardedKey !== 'function') return;
  api.onForwardedKey((key) => replayForwardedKey(key));
}
