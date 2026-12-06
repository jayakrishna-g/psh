const { contextBridge, ipcRenderer } = require('electron');
const invoke = (method, args) =>
  ipcRenderer.invoke('fixture-browser-command', method, args);
const subscribe = (channel, listener) => {
  const handler = (_event, state) => listener(state);
  ipcRenderer.on(channel, handler);
  return () => ipcRenderer.removeListener(channel, handler);
};
contextBridge.exposeInMainWorld('electronAPI', {
  platform: process.platform,
  browserSurfaceMode: process.env.CAIRNLY_BROWSER_WEBVIEW === '1' ? 'webview' : 'native',
  // Browser chrome subscribes to the shared host state for its agent indicator.
  sendMessage: (message) => ipcRenderer.send('ui-message', message),
  onHostMessage: (listener) => subscribe('host-message', listener),
  onDesktopState: (listener) => subscribe('desktop-state', listener),
  onSpacesChanged: (listener) => subscribe('spaces:changed', listener),
  getBrowserLibrary: () => ipcRenderer.invoke('browser-library:get'),
  updateBrowserLibrary: (args) => ipcRenderer.invoke('browser-library:update', args),
  getBrowserImportProfiles: () => ipcRenderer.invoke('browser-import:profiles'),
  prepareBrowserImport: (args) =>
    ipcRenderer.invoke('browser-import:prepare', args),
  applyBrowserImport: (token) =>
    ipcRenderer.invoke('browser-import:apply', token),
  cancelBrowserImport: (token) =>
    ipcRenderer.invoke('browser-import:cancel', token),
  onBrowserLibraryChanged: (listener) =>
    subscribe('browser-library:changed', listener),
  chatBrowserRegister: (args) => ipcRenderer.invoke('chat-browser:register', args),
  chatBrowserOpen: (args) => ipcRenderer.invoke('chat-browser:open', args),
  chatBrowserNavigate: (args) => ipcRenderer.invoke('chat-browser:navigate', args),
  chatBrowserSetBounds: (args) => ipcRenderer.invoke('chat-browser:bounds', args),
  chatBrowserDetach: (args) => ipcRenderer.invoke('chat-browser:detach', args),
  chatBrowserCaptureScreenshot: (args) => ipcRenderer.invoke('chat-browser:capture-screenshot', args),
  chatBrowserFind: (args) => ipcRenderer.invoke('chat-browser:find', args),
  chatBrowserStopFind: (args) => ipcRenderer.invoke('chat-browser:stop-find', args),
  chatBrowserBack: (browserId) => ipcRenderer.invoke('chat-browser:back', { browserId }),
  chatBrowserForward: (browserId) => ipcRenderer.invoke('chat-browser:forward', { browserId }),
  chatBrowserReload: (browserId) => ipcRenderer.invoke('chat-browser:reload', { browserId }),
  chatBrowserFocus: (args) => ipcRenderer.invoke('chat-browser:focus', args),
  chatBrowserStop: (browserId) => ipcRenderer.invoke('chat-browser:stop', { browserId }),
  chatBrowserSetZoom: (args) => ipcRenderer.invoke('chat-browser:set-zoom', args),
  onChatBrowserState: (listener) => subscribe('chat-browser:state', listener),
  onChatBrowserRequestFind: (listener) =>
    subscribe('chat-browser:request-find', listener),
  onChatBrowserCommand: (listener) =>
    subscribe('chat-browser:command', listener),
  getBrowserCookieImportState: () => ipcRenderer.invoke('browser:cookie-import-state'),
});

contextBridge.exposeInMainWorld('browserFixture', {
  setLibraryFailure: (value) => invoke('libraryFailure', value),
  setImportFileResult: (value) => invoke('importFileResult', value),
});
