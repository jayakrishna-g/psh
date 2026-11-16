import type { MrChatAction } from './mr-chat-context';

export const MR_HUB_LAUNCHER_ACTION_EVENT = 'mr-hub:launcher-action';

export function dispatchMrLauncherAction(action: MrChatAction): void {
  if (typeof window === 'undefined') return;
  window.dispatchEvent(
    new CustomEvent(MR_HUB_LAUNCHER_ACTION_EVENT, { detail: { action } }),
  );
}

export function subscribeMrLauncherAction(
  handler: (action: MrChatAction) => void,
): () => void {
  if (typeof window === 'undefined') return () => {};
  const listener = (event: Event) => {
    const detail = (event as CustomEvent<{ action?: MrChatAction }>).detail;
    if (detail?.action) handler(detail.action);
  };
  window.addEventListener(MR_HUB_LAUNCHER_ACTION_EVENT, listener);
  return () => window.removeEventListener(MR_HUB_LAUNCHER_ACTION_EVENT, listener);
}
