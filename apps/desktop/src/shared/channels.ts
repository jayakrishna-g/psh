export const IPC = {
  // Folder / workspace management
  selectFolder: 'select-folder',
  selectScratchpadFolder: 'select-scratchpad-folder',
  getRecentFolders: 'get-recent-folders',
  getCurrentFolder: 'get-current-folder',
  listLocalWorkspaces: 'list-local-workspaces',
  reconcileManagerWorkspaces: 'reconcile-manager-workspaces',
  openChatDeepLink: 'open-chat-deep-link',
  renameLocalWorkspace: 'rename-local-workspace',
  updateLocalWorkspace: 'update-local-workspace',
  deleteLocalWorkspace: 'delete-local-workspace',
  listRemovedLocalWorkspaces: 'list-removed-local-workspaces',
  restoreRemovedLocalWorkspace: 'restore-removed-local-workspace',
  purgeRemovedLocalWorkspace: 'purge-removed-local-workspace',
  followMovedWorkspace: 'follow-moved-workspace',
  /** Main → renderer: projects that now go by another id ({ from, to }[]). */
  workspacesMoved: 'workspaces-moved',
  /** Recent project id changes, replayed by a renderer as it starts. */
  listWorkspaceMoves: 'list-workspace-moves',
  initWorkspace: 'init-workspace',
  ensureDefaultWorkspace: 'ensure-default-workspace',
  ensureNoProjectWorkspace: 'ensure-no-project-workspace',
  activateWorkspace: 'activate-workspace',
  getWorkspaceSession: 'get-workspace-session',
  refreshWorkspaceGitStates: 'workspace-git-state:refresh-many',
  refreshWorkspaceGitIdentity: 'workspace-git-identity:refresh',
  refreshWorkspaceGitIdentities: 'workspace-git-identity:refresh-many',

  // App-level runtime
  ensureAppRuntime: 'ensure-app-runtime',
  retryNetworkCheck: 'retry-network-check',
  restoreLastActiveWorkspace: 'restore-last-active-workspace',
  getClientIdentity: 'get-client-identity',
  getWebClientBridgePreloadPath: 'get-web-client-bridge-preload-path',
  getExperimentalFeatures: 'experimental-features:get',
  setExperimentalFeature: 'experimental-features:set',

  // Arc-style execution Spaces
  listSpaces: 'spaces:list',
  createSshSpace: 'spaces:create-ssh',
  activateSpace: 'spaces:activate',
  connectSpace: 'spaces:connect',
  disconnectSpace: 'spaces:disconnect',
  removeSpace: 'spaces:remove',
  forceRestartSpace: 'spaces:force-restart',
  updateSpacePreferences: 'spaces:updatePreferences',
  spacesChanged: 'spaces:changed',

  // Hand-off: move a Chat and its project to another Space
  handoffPreflight: 'handoff:preflight',
  handoffStart: 'handoff:start',
  handoffCancel: 'handoff:cancel',
  handoffProgress: 'handoff:progress', // main → renderer: phase and transfer progress

  // User-initiated application window screenshots
  appShotOpenPicker: 'app-shot:open-picker',
  appShotCaptureSource: 'app-shot:capture-source',
  appShotOpenScreenRecordingSettings: 'app-shot:open-screen-recording-settings',

  // Global Ghost Mode surface
  ghostModeGetShortcut: 'ghost-mode:get-shortcut',
  ghostModeSetShortcut: 'ghost-mode:set-shortcut',
  ghostModeGetSnapshot: 'ghost-mode:get-snapshot',
  ghostModeInvoke: 'ghost-mode:invoke',
  ghostModeCreateFreshChat: 'ghost-mode:create-fresh-chat',
  ghostModeClaimSubmission: 'ghost-mode:claim-submission',
  ghostModeHide: 'ghost-mode:hide',
  ghostModeResize: 'ghost-mode:resize',
  ghostModeSelectChat: 'ghost-mode:select-chat',
  ghostModeContinueInDesktop: 'ghost-mode:continue-in-desktop',
  ghostModeSnapshot: 'ghost-mode:snapshot',

  desktopPetSetVisible: 'desktop-pet:set-visible',
  desktopPetOpenGhost: 'desktop-pet:open-ghost',
  desktopPetSubmitPrompt: 'desktop-pet:submit-prompt',
  desktopPetSetPanel: 'desktop-pet:set-panel',
  desktopPetGetPanel: 'desktop-pet:get-panel',
  desktopPetPanelChanged: 'desktop-pet:panel-changed',
  desktopPetOpenNotification: 'desktop-pet:open-notification',
  desktopPetDrag: 'desktop-pet:drag',
  desktopPetMoveBy: 'desktop-pet:move-by',
  desktopPetShowMenu: 'desktop-pet:show-menu',
  desktopPetResetPosition: 'desktop-pet:reset-position',
  desktopPetGetActivity: 'desktop-pet:get-activity',
  desktopPetPublishActivity: 'desktop-pet:publish-activity',
  desktopPetPublishStreamActivity: 'desktop-pet:publish-stream-activity',
  desktopPetActivityChanged: 'desktop-pet:activity-changed',
  desktopPetListCodexPets: 'desktop-pet:list-codex-pets',
  desktopPetImportCodexPet: 'desktop-pet:import-codex-pet',
  desktopPetLoadCodexPet: 'desktop-pet:load-codex-pet',

  // Orchestrator bridge
  uiMessage: 'ui-message',
  hostMessage: 'host-message',
  desktopState: 'desktop-state',
  prepareWebClientSession: 'prepare-web-client-session',
  getProfile: 'get-profile',
  importChromeCookies: 'import-chrome-cookies',
  getBrowserCookieImportState: 'browser:cookie-import-state',
  dismissBrowserCookieBanner: 'browser:cookie-import-dismiss',

  // Renderer-owned dock control (main → renderer intent, renderer → main facts/result)
  dockControlCommand: 'dock-control-command',
  dockControlResult: 'dock-control-result',
  dockObservationEvent: 'dock-observation-event',
  closeActivePanel: 'dock:close-active-panel',
  openNewPanel: 'dock:open-new-panel',
  // App keys pressed while a native browser view has focus (shared/forwarded-key.ts)
  forwardedKey: 'window:forwarded-key',

  // Chat browser native view
  chatBrowserRegister: 'chat-browser:register',
  chatBrowserOpen: 'chat-browser:open',
  browserLibraryGet: 'browser-library:get',
  browserLibraryUpdate: 'browser-library:update',
  browserLibraryChanged: 'browser-library:changed',
  browserImportProfiles: 'browser-import:profiles',
  browserImportPrepare: 'browser-import:prepare',
  browserImportApply: 'browser-import:apply',
  browserImportCancel: 'browser-import:cancel',
  chatBrowserBounds: 'chat-browser:bounds',
  chatBrowserNavigate: 'chat-browser:navigate',
  chatBrowserBack: 'chat-browser:back',
  chatBrowserForward: 'chat-browser:forward',
  chatBrowserReload: 'chat-browser:reload',
  chatBrowserFocus: 'chat-browser:focus',
  chatBrowserStop: 'chat-browser:stop',
  chatBrowserSetZoom: 'chat-browser:set-zoom',
  chatBrowserFind: 'chat-browser:find',
  chatBrowserStopFind: 'chat-browser:stop-find',
  // main -> renderer: the page (native view) saw Cmd/Ctrl+F; open its find bar.
  chatBrowserRequestFind: 'chat-browser:request-find',
  chatBrowserCommand: 'chat-browser:command',
  chatBrowserCaptureScreenshot: 'chat-browser:capture-screenshot',
  chatBrowserDetach: 'chat-browser:detach',
  chatBrowserDestroyPane: 'chat-browser:destroy-pane',
  chatBrowserState: 'chat-browser:state',

  // Terminal PTY
  ptyCreate: 'pty-create',
  ptyWrite: 'pty-write',
  ptyResize: 'pty-resize',
  ptyKill: 'pty-kill',
  ptyList: 'pty-list',
  ptyReplay: 'pty-replay',
  ptyRename: 'pty-rename',
  ptyRestart: 'pty-restart',
  ptyDetach: 'pty-detach',
  ptyClearBuffer: 'pty-clear-buffer',
  ptyData: 'pty-data',
  ptyExit: 'pty-exit',
  ptyStatus: 'pty-status',

  // SSH config
  getDefaultSshConfigPath: 'get-default-ssh-config-path',
  listSshHosts: 'list-ssh-hosts',
  selectSshConfigFile: 'select-ssh-config-file',

  // Remote workspaces
  addRemoteWorkspace: 'add-remote-workspace',
  renameRemoteWorkspace: 'rename-remote-workspace',
  updateRemoteWorkspace: 'update-remote-workspace',
  removeRemoteWorkspace: 'remove-remote-workspace',
  listRemoteWorkspaces: 'list-remote-workspaces',
  listRemoteHosts: 'list-remote-hosts',
  readRemoteHostConnectionLog: 'read-remote-host-connection-log',
  connectRemoteHost: 'connect-remote-host',
  checkRemoteHostHealth: 'check-remote-host-health',
  disconnectRemoteHost: 'disconnect-remote-host',
  connectRemoteWorkspace: 'connect-remote-workspace',
  disconnectRemoteWorkspace: 'disconnect-remote-workspace',
  sshPickerConnect: 'ssh-picker-connect',
  sshPickerSave: 'ssh-picker-save',
  sshPickerDispose: 'ssh-picker-dispose',
  sshBootstrapProgress: 'ssh-bootstrap-progress', // main → renderer: remote runtime install/connect phases
  sshHostStateChanged: 'ssh-host-state-changed', // main → renderer: host connection lifecycle


  // Git
  gitStatus: 'git-status',
  gitBranchInfo: 'git-branch-info',
  gitFilePatch: 'git-file-patch',
  gitFilePatchInfo: 'git-file-patch-info',
  gitAllChangesPatch: 'git-all-changes-patch',
  gitBranches: 'git-branches',
  gitCheckout: 'git-checkout',
  gitCreateBranch: 'git-create-branch',
  gitLog: 'git-log',
  gitStageFiles: 'git-stage-files',
  gitUnstageFiles: 'git-unstage-files',
  gitDiscardFiles: 'git-discard-files',
  gitStageHunk: 'git-stage-hunk',
  gitCommit: 'git-commit',
  gitPush: 'git-push',
  gitShip: 'git-ship',
  gitWorktreeList: 'git-worktree-list',
  gitWorktreeCreate: 'git-worktree-create',
  gitWorktreeRemove: 'git-worktree-remove',
  createWorktreeWorkspace: 'create-worktree-workspace',
  attachWorktreeWorkspace: 'attach-worktree-workspace',
  gitlabStatus: 'gitlab-status',
  gitlabCreateMergeRequest: 'gitlab-create-merge-request',

  // MR Hub local checkout
  mrCheckoutStart: 'mr-checkout-start',
  mrCheckoutAttach: 'mr-checkout-attach',
  mrCheckoutCleanup: 'mr-checkout-cleanup',
  mrCheckoutList: 'mr-checkout-list',
  mrCheckoutTargets: 'mr-checkout-targets',
  gitlabProjectImport: 'gitlab-project-import',

  // Filesystem
  fsCreateFolder: 'fs:createFolder',
  fsListChildren: 'fs:listChildren',
  fsIndexWorkspace: 'fs:indexWorkspace',
  fsInvalidateWorkspaceIndex: 'fs:invalidateWorkspaceIndex',
  fsPreviewFile: 'fs:previewFile',
  fsWriteFile: 'fs:writeFile',
  fsResolvePath: 'fs:resolvePath',
  revealPath: 'reveal-path',
  showItemInFolder: 'show-item-in-folder',

  // Editors
  openInVscode: 'open-in-vscode',
  detectEditors: 'detect-editors',
  launchEditor: 'launch-editor',
  openExternalUrl: 'open-external-url',
  openVsxFetch: 'open-vsx-fetch',

  // Developer / debug
  getDebugInfo: 'get-debug-info',
  getRuntimeHealth: 'get-runtime-health',
  getSshTunnelInfo: 'get-ssh-tunnel-info',

  // Runtime Manager
  runtimeManagerList: 'runtime-manager:list',
  runtimeManagerReadLog: 'runtime-manager:read-log',
  runtimeManagerReadElectronLog: 'runtime-manager:read-electron-log',
  runtimeManagerListDesktopLogs: 'runtime-manager:list-desktop-logs',
  runtimeManagerListLogFiles: 'runtime-manager:list-log-files',
  runtimeHostOverview: 'runtime-host:overview',
  runtimeHostControl: 'runtime-host:control',
  runtimeHostSetStartAtLogin: 'runtime-host:set-start-at-login',
  trayUnreadChatsUpdate: 'tray:unread-chats-update',

  // Settings → Storage

  // App issues
  appIssueEvent: 'app-issue-event',
  appIssueList: 'app-issue-list',
  appIssueDismiss: 'app-issue-dismiss',
  appIssueClear: 'app-issue-clear',
  appIssueReport: 'app-issue-report',
  /** Run an action by id. Routes to the main-process action-handler registry. */
  appIssueRunAction: 'app-issue-run-action',

  // Onboarding / feature tours
  getInitialRoute: 'get-initial-route',
  getOnboardingSession: 'get-onboarding-session',
  runOnboardingAction: 'run-onboarding-action',
  markOnboardingItem: 'mark-onboarding-item',
  completeOnboarding: 'complete-onboarding',
  resetOnboarding: 'reset-onboarding',
  markTourSeen: 'mark-tour-seen',
  resetTours: 'reset-tours',
  getPendingAppLifecycleNotification: 'get-pending-app-lifecycle-notification',
  markAppLifecycleNotificationShown: 'mark-app-lifecycle-notification-shown',

  // Client installations
  listClientInstallations: 'list-client-installations',
  installClientInstallation: 'install-client-installation',

  // AI apps MCP cross-install
  detectAiApps: 'detect-ai-apps',
  readAppMcpConfig: 'read-app-mcp-config',
  installMcpToApps: 'install-mcp-to-apps',
  uninstallMcpFromApp: 'uninstall-mcp-from-app',
  getInstalledAppsForAlias: 'get-installed-apps-for-alias',

  // Version incompatibility (renderer → main)
  reportVersionIncompatible: 'report-version-incompatible',

  // Native desktop notifications (renderer → main)
  notifyNotification: 'notify-notification',

  // Custom desktop window chrome (renderer → main)
  windowMinimize: 'window:minimize',
  windowToggleMaximize: 'window:toggle-maximize',
  windowClose: 'window:close',
  windowShowMenu: 'window:show-menu',
  windowIsMaximized: 'window:is-maximized',      // renderer → main: query current state
  windowMaximizedChanged: 'window:maximized-changed', // main → renderer: state changed
  appMenuCommand: 'app-menu:command', // main → renderer: a View menu command to run
  windowTheme: 'window:theme', // renderer → main: native appearance and window background
  appMenuState: 'app-menu:state', // renderer → main: the theme mode and shortcuts the menu shows

  // Auto-update (renderer ↔ main)
  updaterCheckNow: 'updater-check-now',          // renderer → main: trigger check
  updaterInstall: 'updater-install',              // renderer → main: spawn install
  updaterSimulate: 'updater-simulate',            // renderer → main: dev-only state simulation
  updaterChecking: 'updater-checking',            // main → renderer: check started
  updaterAvailable: 'updater-available',          // main → renderer: new version detected
  updaterInstalling: 'updater-installing',        // main → renderer: install starting (offline)
  updaterError: 'updater-error',                  // main → renderer: error message
  updaterNotAvailable: 'updater-not-available',   // main → renderer: no update found
  updaterReset: 'updater-reset',                  // main → renderer: return updater UI to idle
} as const;

export type IpcChannel = (typeof IPC)[keyof typeof IPC];
