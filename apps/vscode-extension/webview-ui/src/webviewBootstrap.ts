import { isRuntimePanelTab, type RuntimePanelTab } from './runtimePanel';

export type WebviewBootstrap =
  | { kind: 'sidebar' }
  | { kind: 'runtimePanel'; tab: RuntimePanelTab };

declare global {
  interface Window {
    __PSH_WEBVIEW_BOOTSTRAP__?: WebviewBootstrap;
  }
}

export function readWebviewBootstrap(): WebviewBootstrap {
  const bootstrap = window.__PSH_WEBVIEW_BOOTSTRAP__;
  if (bootstrap?.kind === 'runtimePanel' && isRuntimePanelTab(bootstrap.tab)) {
    return bootstrap;
  }
  return { kind: 'sidebar' };
}
