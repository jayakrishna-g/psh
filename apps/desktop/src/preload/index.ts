import { contextBridge, ipcRenderer, webUtils } from 'electron';
import { isViewMenuCommand } from '../shared/app-menu';
import { IPC } from '../shared/channels';
import type { UpdaterSimulationState } from '../shared/updater-types';
import type {
  DesktopExtendedState,
  ElectronAPI,
  PtySessionInfo,
  SshBootstrapProgress,
} from './api';
import type { DockControlCommand } from '../shared/surface-display-types';
import type { ChatBrowserSurface } from '../shared/browser-surface-types';
import type {
  GhostModeSnapshot,
} from '../shared/ghost-mode-types';
import type { PetActivity, PetMenuRequest, PetPanel } from '../shared/desktop-pet-types';
import type { ForwardedKey } from '../shared/forwarded-key';

const forceCustomTitleBar = process.env?.CAIRNLY_FORCE_CUSTOM_TITLEBAR === '1';
const browserSurfaceMode = process.env?.CAIRNLY_BROWSER_WEBVIEW === '1' ? 'webview' : 'native';
const windowKind = process.argv.includes('--cairnly-window-kind=ghost')
  ? 'ghost'
  : process.argv.includes('--cairnly-window-kind=pet') ? 'pet' : 'main';

const electronAPI: ElectronAPI = {
  appShotOpenPicker: () => ipcRenderer.invoke(IPC.appShotOpenPicker),
  appShotCaptureSource: (request) => ipcRenderer.invoke(IPC.appShotCaptureSource, request),
  appShotOpenScreenRecordingSettings: () =>
    ipcRenderer.invoke(IPC.appShotOpenScreenRecordingSettings),
  windowKind,
  browserSurfaceMode,
  setDesktopPetVisible: (enabled, displayMode = 'always') => ipcRenderer.invoke(IPC.desktopPetSetVisible, enabled, displayMode),
  openDesktopPetGhost: (view) => ipcRenderer.invoke(IPC.desktopPetOpenGhost, view),
  submitDesktopPetPrompt: (text) => ipcRenderer.invoke(IPC.desktopPetSubmitPrompt, text),
  setDesktopPetPanel: (panel) => ipcRenderer.invoke(IPC.desktopPetSetPanel, panel),
  onDesktopPetPanel: (callback) => {
    const listener = (_event: Electron.IpcRendererEvent, panel: PetPanel) => callback(panel);
    ipcRenderer.on(IPC.desktopPetPanelChanged, listener);
    return () => ipcRenderer.removeListener(IPC.desktopPetPanelChanged, listener);
  },
  openDesktopPetNotification: (target) => ipcRenderer.invoke(IPC.desktopPetOpenNotification, target),
  dragDesktopPet: (phase) => ipcRenderer.send(IPC.desktopPetDrag, phase),
  moveDesktopPetBy: (step) => ipcRenderer.send(IPC.desktopPetMoveBy, step),
  showDesktopPetMenu: (request: PetMenuRequest) => ipcRenderer.invoke(IPC.desktopPetShowMenu, request),
  resetDesktopPetPosition: () => ipcRenderer.invoke(IPC.desktopPetResetPosition),
  getDesktopPetActivity: () => ipcRenderer.invoke(IPC.desktopPetGetActivity),
  publishDesktopPetActivity: (activity: PetActivity) => ipcRenderer.send(IPC.desktopPetPublishActivity, activity),
  publishDesktopPetStreamActivity: (activity) => ipcRenderer.send(IPC.desktopPetPublishStreamActivity, activity),
  onDesktopPetActivity: (callback) => {
    const listener = (_event: Electron.IpcRendererEvent, activity: PetActivity) => callback(activity);
    ipcRenderer.on(IPC.desktopPetActivityChanged, listener);
    return () => ipcRenderer.removeListener(IPC.desktopPetActivityChanged, listener);
  },
  listCodexPets: () => ipcRenderer.invoke(IPC.desktopPetListCodexPets),
  importCodexPet: (kind) => ipcRenderer.invoke(IPC.desktopPetImportCodexPet, kind),
  loadCodexPet: (key) => ipcRenderer.invoke(IPC.desktopPetLoadCodexPet, key),
  getGhostModeShortcut: () => ipcRenderer.invoke(IPC.ghostModeGetShortcut),
  setGhostModeShortcut: (accelerator) =>
    ipcRenderer.invoke(IPC.ghostModeSetShortcut, { accelerator }),
  getGhostModeSnapshot: () => ipcRenderer.invoke(IPC.ghostModeGetSnapshot),
  getDesktopPetPanel: () => ipcRenderer.invoke(IPC.desktopPetGetPanel),
  invokeGhostMode: () => ipcRenderer.invoke(IPC.ghostModeInvoke),
  createFreshGhostChat: () => ipcRenderer.invoke(IPC.ghostModeCreateFreshChat),
  claimGhostSubmission: (id) => ipcRenderer.invoke(IPC.ghostModeClaimSubmission, id),
  hideGhostMode: () => ipcRenderer.invoke(IPC.ghostModeHide),
  resizeGhostMode: (request) => ipcRenderer.send(IPC.ghostModeResize, request),
  selectGhostChat: (chatId) => ipcRenderer.invoke(IPC.ghostModeSelectChat, { chatId }),
  continueGhostChatInDesktop: () => ipcRenderer.invoke(IPC.ghostModeContinueInDesktop),
  onGhostModeSnapshot: (callback) => {
    const listener = (_event: Electron.IpcRendererEvent, snapshot: GhostModeSnapshot) =>
      callback(snapshot);
    ipcRenderer.on(IPC.ghostModeSnapshot, listener);
    return () => ipcRenderer.removeListener(IPC.ghostModeSnapshot, listener);
  },
  // Folder management
  selectFolder: () => ipcRenderer.invoke(IPC.selectFolder),
  selectScratchpadFolder: (workspaceId: string) =>
    ipcRenderer.invoke(IPC.selectScratchpadFolder, { workspaceId }),
  resolveDroppedFilePath: (file: File) => webUtils.getPathForFile(file),
  getRecentFolders: () => ipcRenderer.invoke(IPC.getRecentFolders),
  getCurrentFolder: () => ipcRenderer.invoke(IPC.getCurrentFolder),
  ensureAppRuntime: () => ipcRenderer.invoke(IPC.ensureAppRuntime),
  retryNetworkCheck: () => ipcRenderer.invoke(IPC.retryNetworkCheck),
  prepareWebClientSession: (webClientUrl: string) =>
    ipcRenderer.invoke(IPC.prepareWebClientSession, webClientUrl),
  getProfile: () => ipcRenderer.invoke(IPC.getProfile),
  importChromeCookies: () => ipcRenderer.invoke(IPC.importChromeCookies),
  getBrowserCookieImportState: () => ipcRenderer.invoke(IPC.getBrowserCookieImportState),
  dismissBrowserCookieBanner: () => ipcRenderer.invoke(IPC.dismissBrowserCookieBanner),
  getWebClientBridgePreloadPath: () => ipcRenderer.invoke(IPC.getWebClientBridgePreloadPath),
  restoreLastActiveWorkspace: () => ipcRenderer.invoke(IPC.restoreLastActiveWorkspace),
  getClientIdentity: () => ipcRenderer.invoke(IPC.getClientIdentity),
  getExperimentalFeatures: () => ipcRenderer.invoke(IPC.getExperimentalFeatures),
  setExperimentalFeature: (id, enabled) =>
    ipcRenderer.invoke(IPC.setExperimentalFeature, { id, enabled }),
  listSpaces: (appearance) => ipcRenderer.invoke(IPC.listSpaces, appearance),
  createSshSpace: (request) => ipcRenderer.invoke(IPC.createSshSpace, request),
  activateSpace: (spaceId: string) => ipcRenderer.invoke(IPC.activateSpace, { spaceId }),
  connectSpace: (spaceId: string) => ipcRenderer.invoke(IPC.connectSpace, { spaceId }),
  disconnectSpace: (request) => ipcRenderer.invoke(IPC.disconnectSpace, request),
  removeSpace: (request) => ipcRenderer.invoke(IPC.removeSpace, request),
  forceRestartSpace: (request) => ipcRenderer.invoke(IPC.forceRestartSpace, request),
  updateSpacePreferences: (spaceId, preferences) => ipcRenderer.invoke(IPC.updateSpacePreferences, { spaceId, preferences }),
  onSpacesChanged: (callback) => {
    const listener = (_event: Electron.IpcRendererEvent, snapshot: Parameters<typeof callback>[0]) => {
      callback(snapshot);
    };
    ipcRenderer.on(IPC.spacesChanged, listener);
    return () => ipcRenderer.removeListener(IPC.spacesChanged, listener);
  },
  handoffPreflight: (request) => ipcRenderer.invoke(IPC.handoffPreflight, request),
  handoffStart: (request) => ipcRenderer.invoke(IPC.handoffStart, request),
  handoffCancel: (handoffId: string) => ipcRenderer.invoke(IPC.handoffCancel, { handoffId }),
  onHandoffProgress: (callback) => {
    const listener = (_event: Electron.IpcRendererEvent, progress: Parameters<typeof callback>[0]) => {
      callback(progress);
    };
    ipcRenderer.on(IPC.handoffProgress, listener);
    return () => ipcRenderer.removeListener(IPC.handoffProgress, listener);
  },
  listLocalWorkspaces: () => ipcRenderer.invoke(IPC.listLocalWorkspaces),
  reconcileManagerWorkspaces: () => ipcRenderer.invoke(IPC.reconcileManagerWorkspaces),
  openChatDeepLink: request => ipcRenderer.invoke(IPC.openChatDeepLink, request),
  renameLocalWorkspace: (workspaceId: string, label: string) =>
    ipcRenderer.invoke(IPC.renameLocalWorkspace, { workspaceId, label }),
  updateLocalWorkspace: (workspaceId, patch) =>
    ipcRenderer.invoke(IPC.updateLocalWorkspace, { workspaceId, patch }),
  deleteLocalWorkspace: (workspaceId, request) =>
    ipcRenderer.invoke(IPC.deleteLocalWorkspace, { workspaceId, request }),
  listRemovedLocalWorkspaces: () => ipcRenderer.invoke(IPC.listRemovedLocalWorkspaces),
  restoreRemovedLocalWorkspace: (workspaceId) =>
    ipcRenderer.invoke(IPC.restoreRemovedLocalWorkspace, { workspaceId }),
  purgeRemovedLocalWorkspace: (workspaceId) =>
    ipcRenderer.invoke(IPC.purgeRemovedLocalWorkspace, { workspaceId }),
  followMovedWorkspace: (workspaceId) =>
    ipcRenderer.invoke(IPC.followMovedWorkspace, { workspaceId }),
  onWorkspacesMoved: (callback) => {
    const listener = (_event: Electron.IpcRendererEvent, moves: Parameters<typeof callback>[0]) => {
      callback(moves);
    };
    ipcRenderer.on(IPC.workspacesMoved, listener);
    return () => ipcRenderer.removeListener(IPC.workspacesMoved, listener);
  },
  listWorkspaceMoves: () => ipcRenderer.invoke(IPC.listWorkspaceMoves),
  createWorktreeWorkspace: (sourceWorkspaceId, request, owner) =>
    ipcRenderer.invoke(IPC.createWorktreeWorkspace, { sourceWorkspaceId, request, owner }),
  attachWorktreeWorkspace: (sourceWorkspaceId, workspaceRoot, label, owner) =>
    ipcRenderer.invoke(IPC.attachWorktreeWorkspace, { sourceWorkspaceId, workspaceRoot, label, owner }),
  platform: process.platform,
  customTitleBar: process.platform !== 'darwin' || forceCustomTitleBar,
  minimizeWindow: () => ipcRenderer.invoke(IPC.windowMinimize),
  toggleMaximizeWindow: () => ipcRenderer.invoke(IPC.windowToggleMaximize),
  closeWindow: () => ipcRenderer.invoke(IPC.windowClose),
  showWindowMenu: (label: string, x?: number, y?: number) =>
    ipcRenderer.invoke(IPC.windowShowMenu, { label, x, y }),
  isWindowMaximized: () => ipcRenderer.invoke(IPC.windowIsMaximized),
  onWindowMaximizedChange: (callback: (maximized: boolean) => void) => {
    const listener = (_event: Electron.IpcRendererEvent, maximized: boolean) => callback(maximized);
    ipcRenderer.on(IPC.windowMaximizedChanged, listener);
    return () => ipcRenderer.removeListener(IPC.windowMaximizedChanged, listener);
  },
  setAppMenuState: (state) => ipcRenderer.send(IPC.appMenuState, state),
  setWindowTheme: (state) => ipcRenderer.send(IPC.windowTheme, state),
  onAppMenuCommand: (callback) => {
    const listener = (_event: Electron.IpcRendererEvent, command: unknown) => {
      if (isViewMenuCommand(command)) callback(command);
    };
    ipcRenderer.on(IPC.appMenuCommand, listener);
    return () => ipcRenderer.removeListener(IPC.appMenuCommand, listener);
  },

  // Orchestrator: renderer → main
  sendMessage: (message: unknown) => ipcRenderer.send(IPC.uiMessage, message),
  // Main reads a single request argument; a positional label was dropped.
  initWorkspace: (workspacePath: string, label?: string | null, options?: { restoreArchived?: boolean }) =>
    ipcRenderer.invoke(IPC.initWorkspace, { workspacePath, label: label ?? null, restoreArchived: options?.restoreArchived === true }),
  ensureDefaultWorkspace: (options) =>
    ipcRenderer.invoke(IPC.ensureDefaultWorkspace, options ?? {}),
  ensureNoProjectWorkspace: () => ipcRenderer.invoke(IPC.ensureNoProjectWorkspace),
  activateWorkspace: (workspaceId: string | null) =>
    ipcRenderer.invoke(IPC.activateWorkspace, { workspaceId }),
  getWorkspaceSession: (workspaceId: string) =>
    ipcRenderer.invoke(IPC.getWorkspaceSession, { workspaceId }),
  refreshWorkspaceGitStates: (workspaceIds: string[]) =>
    ipcRenderer.invoke(IPC.refreshWorkspaceGitStates, { workspaceIds }),
  refreshWorkspaceGitIdentity: (workspaceId: string) =>
    ipcRenderer.invoke(IPC.refreshWorkspaceGitIdentity, { workspaceId }),
  refreshWorkspaceGitIdentities: (workspaceIds: string[]) =>
    ipcRenderer.invoke(IPC.refreshWorkspaceGitIdentities, { workspaceIds }),

  // Orchestrator: main → renderer
  onHostMessage: (callback: (message: unknown) => void) => {
    const listener = (_event: Electron.IpcRendererEvent, message: unknown) => callback(message);
    ipcRenderer.on(IPC.hostMessage, listener);
    return () => ipcRenderer.removeListener(IPC.hostMessage, listener);
  },

  // Renderer-owned dock control: main sends UI intent, renderer applies it.
  onDockControlCommand: (callback) => {
    const listener = (_event: Electron.IpcRendererEvent, command: unknown) =>
      callback(command as DockControlCommand);
    ipcRenderer.on(IPC.dockControlCommand, listener);
    return () => ipcRenderer.removeListener(IPC.dockControlCommand, listener);
  },
  onCloseActivePanel: (callback) => {
    const listener = () => callback();
    ipcRenderer.on(IPC.closeActivePanel, listener);
    return () => ipcRenderer.removeListener(IPC.closeActivePanel, listener);
  },
  onOpenNewPanel: (callback) => {
    const listener = () => callback();
    ipcRenderer.on(IPC.openNewPanel, listener);
    return () => ipcRenderer.removeListener(IPC.openNewPanel, listener);
  },
  onForwardedKey: (callback) => {
    const listener = (_event: Electron.IpcRendererEvent, key: unknown) => callback(key as ForwardedKey);
    ipcRenderer.on(IPC.forwardedKey, listener);
    return () => ipcRenderer.removeListener(IPC.forwardedKey, listener);
  },
  sendDockControlResult: (result) => ipcRenderer.send(IPC.dockControlResult, result),
  sendDockObservationEvent: (event) => ipcRenderer.send(IPC.dockObservationEvent, event),

  // Chat browser native view
  getBrowserLibrary: () => ipcRenderer.invoke(IPC.browserLibraryGet),
  getBrowserImportProfiles: () => ipcRenderer.invoke(IPC.browserImportProfiles),
  prepareBrowserImport: request => ipcRenderer.invoke(IPC.browserImportPrepare, request),
  applyBrowserImport: token => ipcRenderer.invoke(IPC.browserImportApply, token),
  cancelBrowserImport: token => ipcRenderer.invoke(IPC.browserImportCancel, token),
  updateBrowserLibrary: request => ipcRenderer.invoke(IPC.browserLibraryUpdate, request),
  onBrowserLibraryChanged: callback => {
    const listener = (_event: Electron.IpcRendererEvent, snapshot: import('../shared/browser-library-types.js').BrowserLibrarySnapshot) => callback(snapshot);
    ipcRenderer.on(IPC.browserLibraryChanged, listener);
    return () => ipcRenderer.removeListener(IPC.browserLibraryChanged, listener);
  },
  chatBrowserOpen: request => ipcRenderer.invoke(IPC.chatBrowserOpen, request),
  chatBrowserRegister: (request) => ipcRenderer.invoke(IPC.chatBrowserRegister, request),
  chatBrowserSetBounds: (request) => ipcRenderer.invoke(IPC.chatBrowserBounds, request),
  chatBrowserNavigate: (request) => ipcRenderer.invoke(IPC.chatBrowserNavigate, request),
  chatBrowserBack: (browserId) => ipcRenderer.invoke(IPC.chatBrowserBack, { browserId }),
  chatBrowserForward: (browserId) => ipcRenderer.invoke(IPC.chatBrowserForward, { browserId }),
  chatBrowserReload: (browserId) => ipcRenderer.invoke(IPC.chatBrowserReload, { browserId }),
  chatBrowserFocus: request => ipcRenderer.invoke(IPC.chatBrowserFocus, request),
  chatBrowserStop: (browserId) => ipcRenderer.invoke(IPC.chatBrowserStop, { browserId }),
  chatBrowserSetZoom: (request) => ipcRenderer.invoke(IPC.chatBrowserSetZoom, request),
  chatBrowserFind: (request) => ipcRenderer.invoke(IPC.chatBrowserFind, request),
  chatBrowserStopFind: (request) => ipcRenderer.invoke(IPC.chatBrowserStopFind, request),
  chatBrowserCaptureScreenshot: (request) =>
    ipcRenderer.invoke(IPC.chatBrowserCaptureScreenshot, request),
  chatBrowserDetach: (request) => ipcRenderer.invoke(IPC.chatBrowserDetach, request),
  chatBrowserDestroyPane: (request) => ipcRenderer.invoke(IPC.chatBrowserDestroyPane, request),
  onChatBrowserState: (callback) => {
    const listener = (_event: Electron.IpcRendererEvent, state: ChatBrowserSurface) =>
      callback(state);
    ipcRenderer.on(IPC.chatBrowserState, listener);
    return () => ipcRenderer.removeListener(IPC.chatBrowserState, listener);
  },
  onChatBrowserRequestFind: (callback) => {
    const listener = (_event: Electron.IpcRendererEvent, payload: { browserId: string }) =>
      callback(payload);
    ipcRenderer.on(IPC.chatBrowserRequestFind, listener);
    return () => ipcRenderer.removeListener(IPC.chatBrowserRequestFind, listener);
  },
  onChatBrowserCommand: callback => {
    const listener = (_event: Electron.IpcRendererEvent, payload: { browserId: string; command: import('../shared/browser-surface-types.js').BrowserChromeCommand }) => callback(payload);
    ipcRenderer.on(IPC.chatBrowserCommand, listener);
    return () => ipcRenderer.removeListener(IPC.chatBrowserCommand, listener);
  },

  // Terminal PTY
  ptyCreate: (id, opts) => ipcRenderer.invoke(IPC.ptyCreate, { id, ...opts }),

  ptyWrite: (id: string, data: string) => ipcRenderer.send(IPC.ptyWrite, { id, data }),

  ptyResize: (id: string, cols: number, rows: number) =>
    ipcRenderer.send(IPC.ptyResize, { id, cols, rows }),

  ptyKill: (id: string) => ipcRenderer.send(IPC.ptyKill, { id }),

  ptyList: (workspaceId?: string) => ipcRenderer.invoke(IPC.ptyList, { workspaceId }),

  ptyReplay: (id: string) => ipcRenderer.invoke(IPC.ptyReplay, { id }),

  ptyRename: (id: string, name: string) => ipcRenderer.invoke(IPC.ptyRename, { id, name }),

  ptyRestart: (id: string) => ipcRenderer.invoke(IPC.ptyRestart, { id }),

  ptyDetach: (id: string) => ipcRenderer.invoke(IPC.ptyDetach, { id }),

  ptyClearBuffer: (id: string) => ipcRenderer.invoke(IPC.ptyClearBuffer, { id }),

  onPtyData: (callback: (id: string, data: string) => void) => {
    const listener = (
      _e: Electron.IpcRendererEvent,
      { id, data }: { id: string; data: string },
    ) => callback(id, data);
    ipcRenderer.on(IPC.ptyData, listener);
    return () => ipcRenderer.removeListener(IPC.ptyData, listener);
  },

  onPtyExit: (callback: (id: string, exitCode: number) => void) => {
    const listener = (
      _e: Electron.IpcRendererEvent,
      { id, exitCode }: { id: string; exitCode: number },
    ) => callback(id, exitCode);
    ipcRenderer.on(IPC.ptyExit, listener);
    return () => ipcRenderer.removeListener(IPC.ptyExit, listener);
  },

  onPtyStatus: (callback) => {
    const listener = (
      _e: Electron.IpcRendererEvent,
      { id, session }: { id: string; session: PtySessionInfo },
    ) => callback(id, session);
    ipcRenderer.on(IPC.ptyStatus, listener);
    return () => ipcRenderer.removeListener(IPC.ptyStatus, listener);
  },

  // SSH config
  getDefaultSSHConfigPath: () => ipcRenderer.invoke(IPC.getDefaultSshConfigPath),
  listSSHHosts: (configPath?: string) => ipcRenderer.invoke(IPC.listSshHosts, { configPath }),
  selectSSHConfigFile: () => ipcRenderer.invoke(IPC.selectSshConfigFile),

  // Remote workspaces
  addRemoteWorkspace: (config: {
    spacePreferences?: import('../shared/space-types.js').SpaceIdentity;
    label: string;
    host: string;
    user: string;
    port: number;
    remoteRoot: string;
    identityFile?: string;
    configAlias?: string;
  }) => ipcRenderer.invoke(IPC.addRemoteWorkspace, config),

  renameRemoteWorkspace: (id: string, label: string) =>
    ipcRenderer.invoke(IPC.renameRemoteWorkspace, { id, label }),

  updateRemoteWorkspace: (id, patch) =>
    ipcRenderer.invoke(IPC.updateRemoteWorkspace, { id, patch }),

  removeRemoteWorkspace: (id: string) =>
    ipcRenderer.invoke(IPC.removeRemoteWorkspace, { id }),

  listRemoteWorkspaces: () =>
    ipcRenderer.invoke(IPC.listRemoteWorkspaces),

  listRemoteHosts: () =>
    ipcRenderer.invoke(IPC.listRemoteHosts),

  readRemoteHostConnectionLog: (id: string) =>
    ipcRenderer.invoke(IPC.readRemoteHostConnectionLog, { id }),

  connectRemoteHost: (id: string) =>
    ipcRenderer.invoke(IPC.connectRemoteHost, { id }),

  checkRemoteHostHealth: (id: string) =>
    ipcRenderer.invoke(IPC.checkRemoteHostHealth, { id }),

  disconnectRemoteHost: (id: string) =>
    ipcRenderer.invoke(IPC.disconnectRemoteHost, { id }),

  connectRemoteWorkspace: (id: string) =>
    ipcRenderer.invoke(IPC.connectRemoteWorkspace, { id }),

  disconnectRemoteWorkspace: (id: string) =>
    ipcRenderer.invoke(IPC.disconnectRemoteWorkspace, { id }),

  sshPickerConnect: (opts: {
    host: string;
    user: string;
    port: number;
    identityFile?: string;
    configAlias?: string;
    password?: string;
  }) => ipcRenderer.invoke(IPC.sshPickerConnect, opts),

  sshPickerSave: (opts: {
    sessionId: string;
    label: string;
    remoteRoot: string;
  }) => ipcRenderer.invoke(IPC.sshPickerSave, opts),

  sshPickerDispose: (sessionId: string) =>
    ipcRenderer.invoke(IPC.sshPickerDispose, { sessionId }),

  onSshBootstrapProgress: (
    callback: (progress: SshBootstrapProgress) => void,
  ) => {
    const listener = (
      _event: Electron.IpcRendererEvent,
      progress: SshBootstrapProgress,
    ) => callback(progress);
    ipcRenderer.on(IPC.sshBootstrapProgress, listener);
    return () => ipcRenderer.removeListener(IPC.sshBootstrapProgress, listener);
  },

  onSshHostStateChanged: (callback) => {
    const listener = (_event: Electron.IpcRendererEvent, state: Parameters<typeof callback>[0]) => {
      callback(state);
    };
    ipcRenderer.on(IPC.sshHostStateChanged, listener);
    return () => ipcRenderer.removeListener(IPC.sshHostStateChanged, listener);
  },


  // Desktop-specific state (lifecycle phase, SSH availability)
  onDesktopState: (callback: (state: DesktopExtendedState) => void) => {
    const listener = (_event: Electron.IpcRendererEvent, state: DesktopExtendedState) =>
      callback(state);
    ipcRenderer.on(IPC.desktopState, listener);
    return () => {
      ipcRenderer.removeListener(IPC.desktopState, listener);
    };
  },

  // Git (IPC — works for both local and SSH workspaces)
  gitStatus: (workspaceId: string) =>
    ipcRenderer.invoke(IPC.gitStatus, { workspaceId }),
  gitBranchInfo: (workspaceId: string) =>
    ipcRenderer.invoke(IPC.gitBranchInfo, { workspaceId }),
  gitFilePatch: (
    workspaceId: string,
    filePath: string,
    status: string,
    fullContext: boolean,
    comparisonRef?: string,
  ) => ipcRenderer.invoke(IPC.gitFilePatch, {
    workspaceId,
    filePath,
    status,
    fullContext,
    comparisonRef,
  }),
  gitFilePatchInfo: (
    workspaceId: string,
    filePath: string,
    status: string,
    fullContext: boolean,
    comparisonRef?: string,
  ) => ipcRenderer.invoke(IPC.gitFilePatchInfo, {
    workspaceId,
    filePath,
    status,
    fullContext,
    comparisonRef,
  }),
  gitAllChangesPatch: (workspaceId: string) =>
    ipcRenderer.invoke(IPC.gitAllChangesPatch, { workspaceId }),
  gitBranches: (workspaceId: string) =>
    ipcRenderer.invoke(IPC.gitBranches, { workspaceId }),
  gitCheckout: (workspaceId: string, branch: string) =>
    ipcRenderer.invoke(IPC.gitCheckout, { workspaceId, branch }),
  gitCreateBranch: (workspaceId: string, branch: string, baseRef?: string) =>
    ipcRenderer.invoke(IPC.gitCreateBranch, { workspaceId, branch, baseRef }),
  gitLog: (workspaceId: string, count?: number) =>
    ipcRenderer.invoke(IPC.gitLog, { workspaceId, count }),
  gitStageFiles: (workspaceId: string, files: string[]) =>
    ipcRenderer.invoke(IPC.gitStageFiles, { workspaceId, files }),
  gitUnstageFiles: (workspaceId: string, files: string[]) =>
    ipcRenderer.invoke(IPC.gitUnstageFiles, { workspaceId, files }),
  gitDiscardFiles: (workspaceId: string, files: unknown[]) =>
    ipcRenderer.invoke(IPC.gitDiscardFiles, { workspaceId, files }),
  gitStageHunk: (workspaceId: string, hunkPatch: string, reverse?: boolean) =>
    ipcRenderer.invoke(IPC.gitStageHunk, { workspaceId, hunkPatch, reverse }),
  gitCommit: (workspaceId: string, request: unknown) =>
    ipcRenderer.invoke(IPC.gitCommit, { workspaceId, request }),
  gitPush: (workspaceId: string, request?: unknown) =>
    ipcRenderer.invoke(IPC.gitPush, { workspaceId, request }),
  gitShip: (workspaceId: string, request: unknown) =>
    ipcRenderer.invoke(IPC.gitShip, { workspaceId, request }),
  gitWorktreeList: (workspaceId: string) =>
    ipcRenderer.invoke(IPC.gitWorktreeList, { workspaceId }),
  gitWorktreeCreate: (workspaceId: string, request: unknown) =>
    ipcRenderer.invoke(IPC.gitWorktreeCreate, { workspaceId, request }),
  gitWorktreeRemove: (workspaceId: string, request: unknown) =>
    ipcRenderer.invoke(IPC.gitWorktreeRemove, { workspaceId, request }),
  gitlabStatus: (workspaceId: string) =>
    ipcRenderer.invoke(IPC.gitlabStatus, { workspaceId }),
  gitlabCreateMergeRequest: (workspaceId: string, request: unknown) =>
    ipcRenderer.invoke(IPC.gitlabCreateMergeRequest, { workspaceId, request }),

  // MR Hub local checkout
  mrCheckoutStart: (request: unknown) =>
    ipcRenderer.invoke(IPC.mrCheckoutStart, request),
  mrCheckoutAttach: (request: unknown) =>
    ipcRenderer.invoke(IPC.mrCheckoutAttach, request),
  mrCheckoutCleanup: (args: { checkoutId: string; hostId?: string }) =>
    ipcRenderer.invoke(IPC.mrCheckoutCleanup, args),
  mrCheckoutList: (args?: { hostId?: string; cloneUrl?: string }) =>
    ipcRenderer.invoke(IPC.mrCheckoutList, args),
  mrCheckoutTargets: () => ipcRenderer.invoke(IPC.mrCheckoutTargets),
  gitlabProjectImport: (request: unknown) =>
    ipcRenderer.invoke(IPC.gitlabProjectImport, request),

  // Filesystem (IPC — works for local, SSH workspace, and SSH picker sessions)
  fsCreateFolder: (request) => ipcRenderer.invoke(IPC.fsCreateFolder, request),
  fsListChildren: (request) => ipcRenderer.invoke(IPC.fsListChildren, request),
  fsInvalidateWorkspaceIndex: (workspaceId) => ipcRenderer.invoke(IPC.fsInvalidateWorkspaceIndex, workspaceId),
  fsIndexWorkspace: (request) => ipcRenderer.invoke(IPC.fsIndexWorkspace, request),
  fsPreviewFile: (request) => ipcRenderer.invoke(IPC.fsPreviewFile, request),
  fsWriteFile: (request) => ipcRenderer.invoke(IPC.fsWriteFile, request),
  fsResolvePath: (request) => ipcRenderer.invoke(IPC.fsResolvePath, request),
  openInVscode: (path: string) => ipcRenderer.invoke(IPC.openInVscode, { path }),
  revealPath: (path: string) => ipcRenderer.invoke(IPC.revealPath, { path }),
  showItemInFolder: (path: string) => ipcRenderer.invoke(IPC.showItemInFolder, { path }),
  openExternalUrl: (url: string) => ipcRenderer.invoke(IPC.openExternalUrl, { url }),
  openVsxFetch: (request: unknown) => ipcRenderer.invoke(IPC.openVsxFetch, request),
  detectEditors: () => ipcRenderer.invoke(IPC.detectEditors),
  launchEditor: (id: string, target: unknown) =>
    ipcRenderer.invoke(IPC.launchEditor, { id, target }),

  // Developer / debug
  getDebugInfo: () => ipcRenderer.invoke(IPC.getDebugInfo),
  getRuntimeHealth: () => ipcRenderer.invoke(IPC.getRuntimeHealth),
  getSshTunnelInfo: () => ipcRenderer.invoke(IPC.getSshTunnelInfo),
  listRuntimeManagerInstances: () => ipcRenderer.invoke(IPC.runtimeManagerList),
  readRuntimeManagerLog: (instanceId, log, fileName) =>
    ipcRenderer.invoke(IPC.runtimeManagerReadLog, { instanceId, log, fileName }),
  listRuntimeLogFiles: (instanceId, log) =>
    ipcRenderer.invoke(IPC.runtimeManagerListLogFiles, { instanceId, log }),
  readRuntimeManagerElectronLog: (fileName) =>
    ipcRenderer.invoke(IPC.runtimeManagerReadElectronLog, { fileName }),
  listDesktopLogFiles: () => ipcRenderer.invoke(IPC.runtimeManagerListDesktopLogs),
  getRuntimeHostOverview: () => ipcRenderer.invoke(IPC.runtimeHostOverview),
  controlRuntimeHost: (action) => ipcRenderer.invoke(IPC.runtimeHostControl, { action }),
  setRuntimeHostStartAtLogin: (enabled) =>
    ipcRenderer.invoke(IPC.runtimeHostSetStartAtLogin, { enabled }),
  updateTrayUnreadChats: (chats, userId, revision) => ipcRenderer.send(IPC.trayUnreadChatsUpdate, { chats, userId, revision }),
  listAppIssues: () => ipcRenderer.invoke(IPC.appIssueList),
  dismissAppIssue: (id: string) => ipcRenderer.invoke(IPC.appIssueDismiss, { id }),
  clearAppIssues: () => ipcRenderer.invoke(IPC.appIssueClear),
  reportAppIssue: (issue: unknown) => ipcRenderer.invoke(IPC.appIssueReport, issue),
  onAppIssue: (callback) => {
    const listener = (_event: Electron.IpcRendererEvent, event: unknown) => callback(event as never);
    ipcRenderer.on(IPC.appIssueEvent, listener);
    return () => ipcRenderer.removeListener(IPC.appIssueEvent, listener);
  },
  runIssueAction: (request) => ipcRenderer.invoke(IPC.appIssueRunAction, request),

  // Onboarding / tours
  initialRoute: windowKind !== 'main'
    ? `/${windowKind}`
    : ipcRenderer.sendSync(IPC.getInitialRoute) as string,
  getOnboardingSession: (request) => ipcRenderer.invoke(IPC.getOnboardingSession, request),
  runOnboardingAction: (request) => ipcRenderer.invoke(IPC.runOnboardingAction, request),
  markOnboardingItem: (request) => ipcRenderer.invoke(IPC.markOnboardingItem, request),
  completeOnboarding: (request) => ipcRenderer.invoke(IPC.completeOnboarding, request),
  resetOnboarding: () => ipcRenderer.invoke(IPC.resetOnboarding),
  markTourSeen: (tourId, completed) =>
    ipcRenderer.invoke(IPC.markTourSeen, { tourId, completed }),
  resetTours: () => ipcRenderer.invoke(IPC.resetTours),
  getPendingAppLifecycleNotification: () =>
    ipcRenderer.invoke(IPC.getPendingAppLifecycleNotification),
  markAppLifecycleNotificationShown: (id) =>
    ipcRenderer.invoke(IPC.markAppLifecycleNotificationShown, { id }),

  // Client installations
  listClientInstallations: () => ipcRenderer.invoke(IPC.listClientInstallations),
  installClientInstallation: (id) =>
    ipcRenderer.invoke(IPC.installClientInstallation, { id }),

  // AI Apps MCP cross-install
  detectAiApps: () => ipcRenderer.invoke(IPC.detectAiApps),
  readAppMcpConfig: (appId: string) =>
    ipcRenderer.invoke(IPC.readAppMcpConfig, { appId }),
  installMcpToApps: (
    appIds: string[],
    alias: string,
    entry: { command?: string; args?: string[]; env?: Record<string, string>; url?: string },
  ) => ipcRenderer.invoke(IPC.installMcpToApps, { appIds, alias, entry }),
  uninstallMcpFromApp: (appId: string, alias: string) =>
    ipcRenderer.invoke(IPC.uninstallMcpFromApp, { appId, alias }),
  getInstalledAppsForAlias: (alias: string) =>
    ipcRenderer.invoke(IPC.getInstalledAppsForAlias, { alias }),

  // Version incompatibility (renderer → main, fire-and-forget)
  reportVersionIncompatible: (message: string) =>
    ipcRenderer.send(IPC.reportVersionIncompatible, { message }),

  // Native desktop notifications (renderer → main, fire-and-forget)
  notifyNotification: (request) =>
    ipcRenderer.send(IPC.notifyNotification, request),

  // Auto-update
  updaterCheckNow: (options?: { userInitiated?: boolean; startPeriodic?: boolean }) =>
    ipcRenderer.invoke(IPC.updaterCheckNow, options),
  updaterInstall: (version: string, channel?: string) =>
    ipcRenderer.invoke(IPC.updaterInstall, { version, channel }),
  updaterSimulate: (state: UpdaterSimulationState) =>
    ipcRenderer.invoke(IPC.updaterSimulate, state),
  onUpdaterChecking: (callback: (info: { userInitiated?: boolean }) => void) => {
    const listener = (
      _e: Electron.IpcRendererEvent,
      info?: { userInitiated?: boolean },
    ) => callback(info ?? {});
    ipcRenderer.on(IPC.updaterChecking, listener);
    return () => ipcRenderer.removeListener(IPC.updaterChecking, listener);
  },
  onUpdaterAvailable: (
    callback: (info: { version: string; staged: boolean; userInitiated?: boolean }) => void,
  ) => {
    const listener = (
      _e: Electron.IpcRendererEvent,
      info: { version: string; staged: boolean; userInitiated?: boolean },
    ) => callback(info);
    ipcRenderer.on(IPC.updaterAvailable, listener);
    return () => ipcRenderer.removeListener(IPC.updaterAvailable, listener);
  },
  onUpdaterInstalling: (callback: (info: { version: string; percent?: number; userInitiated?: boolean }) => void) => {
    const listener = (
      _e: Electron.IpcRendererEvent,
      info: { version: string; percent?: number; userInitiated?: boolean },
    ) => callback(info);
    ipcRenderer.on(IPC.updaterInstalling, listener);
    return () => ipcRenderer.removeListener(IPC.updaterInstalling, listener);
  },
  onUpdaterError: (callback: (info: { message: string; userInitiated?: boolean }) => void) => {
    const listener = (
      _e: Electron.IpcRendererEvent,
      info: { message: string; userInitiated?: boolean },
    ) => callback(info);
    ipcRenderer.on(IPC.updaterError, listener);
    return () => ipcRenderer.removeListener(IPC.updaterError, listener);
  },
  onUpdaterNotAvailable: (callback: (info: { version: string; userInitiated?: boolean }) => void) => {
    const listener = (
      _e: Electron.IpcRendererEvent,
      info: { version: string; userInitiated?: boolean },
    ) => callback(info);
    ipcRenderer.on(IPC.updaterNotAvailable, listener);
    return () => ipcRenderer.removeListener(IPC.updaterNotAvailable, listener);
  },
  onUpdaterReset: (callback: () => void) => {
    const listener = () => callback();
    ipcRenderer.on(IPC.updaterReset, listener);
    return () => ipcRenderer.removeListener(IPC.updaterReset, listener);
  },
};

contextBridge.exposeInMainWorld('electronAPI', electronAPI);
