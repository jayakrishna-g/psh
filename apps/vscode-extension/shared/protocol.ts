/**
 * Re-export protocol types from runtime-bindings.
 *
 * Uses type-only imports to avoid pulling in Node.js runtime code
 * (discovery.js, runtime.js) which would break the webview Vite build.
 */
export type {
  ClientViewState as SidebarViewState,
  UiToHostMessage as WebviewToHostMessage,
  HostToUiMessage as HostToWebviewMessage,
  RuntimePanelViewId,
  RuntimeStatus,
  WorkspaceFileSuggestion,
} from 'cairnly-runtime-bindings/protocol';

export { createEmptyClientViewState as createEmptySidebarState } from 'cairnly-runtime-bindings/protocol';
