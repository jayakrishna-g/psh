import type { RuntimeClientIdentity } from 'zod-runtime-bindings/client-identity';
import type { AppMenuState, ViewMenuCommand } from '../shared/app-menu.js';
import type { OpenVsxFetchRequest, OpenVsxFetchResult } from '../shared/open-vsx.js';
import type { BrowserLibrarySnapshot, BrowserLibraryUpdate } from '../shared/browser-library-types.js';
import type { BrowserImportPreview, BrowserImportProfile, BrowserImportRequest, BrowserImportSummary } from '../shared/browser-import-types.js';
import type {
  AppShotCaptureRequest,
  AppShotPermissionActionResult,
  AppShotResult,
} from '../shared/app-shot-types.js';
import type {
  GhostModeResizeRequest,
  GhostModeShortcutSettings,
  GhostModeSnapshot,
} from '../shared/ghost-mode-types.js';
import type { PetActivity, PetDisplayMode, PetDragPhase, PetMenuAction, PetMenuRequest, PetPanel, PetPrompt, PetStreamActivity } from '../shared/desktop-pet-types.js';
import type { CodexPetAsset, CodexPetSummary } from '../shared/codex-pet-types.js';
import type { NativeNotificationRequest } from '../shared/notification-events.js';
import type { DesktopConnectivityStatus } from '../shared/connectivity.js';
import type {
  ExperimentalFeatureId,
  ExperimentalFeaturesSnapshot,
} from '../shared/experimental-features.js';
import type {
  GitStatus,
  BranchInfo,
  BranchList,
  GitCommit,
  GitFilePatch,
  GitPatchSummary,
  GitWorktree,
  GitDiscardFile,
  WorktreeCreateRequest,
  WorktreeRemoveRequest,
  CreateWorktreeWorkspaceRequest,
  GitCommitRequest,
  GitPushRequest,
  GitMergeRequestRequest,
  GitShipRequest,
  GitShipResult,
  GitLabStatus,
} from '../shared/git-types.js';
import type {
  PtyCreateOpts,
  PtyCreateResult,
  PtyReplayResult,
  PtyRestartResult,
  PtySessionInfo,
} from '../shared/terminal-types.js';
import type {
  ChatBrowserBoundsRequest,
  BrowserChromeCommand,
  ChatBrowserCaptureScreenshotRequest,
  ChatBrowserCaptureScreenshotResult,
  ChatBrowserDetachRequest,
  ChatBrowserFindRequest,
  ChatBrowserNavigateRequest,
  ChatBrowserOpenRequest,
  ChatBrowserRegisterRequest,
  ChatBrowserStopFindRequest,
  ChatBrowserSurface,
  ChatBrowserZoomRequest,
} from '../shared/browser-surface-types.js';
import type {
  WorkspaceFileCreateFolderRequest,
  WorkspaceFileCreateFolderResult,
  WorkspaceFileIndexRequest,
  WorkspaceFileIndexResult,
  WorkspaceFileListRequest,
  WorkspaceFileListResult,
  WorkspaceFilePreviewRequest,
  WorkspaceFilePreviewResult,
  WorkspaceFileResolveRequest,
  WorkspaceFileResolveResult,
  WorkspaceFileWriteRequest,
  WorkspaceFileWriteResult,
} from '../shared/fs-types.js';
import type {
  CompleteOnboardingRequest,
  GetOnboardingSessionRequest,
  MarkOnboardingItemRequest,
  OnboardingActionRequest,
  OnboardingActionResult,
  OnboardingSession,
  OnboardingState,
} from '../shared/onboarding-types.js';
import type {
  ClientInstallation,
  ClientInstallationId,
  ClientInstallationInstallResult,
} from '../shared/client-installations-types.js';
import type {
  AppIssue,
  AppIssueActionId,
  AppIssueActionResult,
  AppIssueEvent,
  AppIssueInput,
} from '../shared/app-issues.js';
import type { AppLifecycleNotification } from '../shared/app-lifecycle-notifications.js';
import type { ForwardedKey } from '../shared/forwarded-key.js';
import type { UpdaterSimulationState } from '../shared/updater-types.js';
import type {
  SpaceActivationResult,
  SpacePreferences,
  SpaceRuntimeOwner,
  SpacesSnapshot,
} from '../shared/space-types.js';
import type {
  DockControlCommand,
  DockControlResult,
  DockObservationEvent,
} from '../shared/surface-display-types.js';
import type {
  DesktopRemovedWorkspaceSummary,
  DesktopWorkspaceSummary,
  DeleteLocalWorkspaceRequest,
  DeleteLocalWorkspaceResult,
  ExplorationWorkspaceCategory,
  WorkspaceGitIdentity,
} from '../shared/workspace-types.js';
import type {
  WorkspaceAppearance,
  WorkspaceEditPatch,
} from '../shared/workspace-appearance.js';
import type {
  BrowserCookieImportState,
  ChromeCookieImportResult,
  DesktopProfile,
} from '../shared/profile-types.js';
import type {
  LaunchLogFile,
  RuntimeManagerElectronLogReadResult,
  RuntimeManagerLogFile,
  RuntimeManagerLogKind,
  RuntimeManagerLogReadResult,
  RuntimeManagerOverview,
} from '../shared/runtime-manager-types.js';
import type {
  AutostartStatus,
  RuntimeHostControlAction,
  RuntimeHostLifecycleStatus,
  RuntimeHostOverview,
  RuntimeHostStatus,
  TrayChatActivityItem,
} from '../shared/runtime-host-types.js';

export type {
  DesktopDailyUsage,
  BrowserCookieImportState,
  ChromeCookieImportResult,
  DesktopProfile,
  DesktopProfileUser,
  DesktopTopModel,
  DesktopUsageTotals,
  DesktopUsageMetrics,
  DesktopUsageMetricsStatus,
} from '../shared/profile-types.js';

export type {
  SpaceActivationResult,
  SpaceConnectionStatus,
  SpaceFailure,
  SpaceKind,
  SpaceSummary,
  SpacesSnapshot,
} from '../shared/space-types.js';

export type {
  LaunchLogFile,
  RuntimeManagerElectronLogReadResult,
  RuntimeManagerInstance,
  RuntimeManagerInstanceStatus,
  RuntimeManagerLogFile,
  RuntimeManagerLogKind,
  RuntimeManagerLogReadResult,
  RuntimeManagerOverview,
} from '../shared/runtime-manager-types.js';

export type {
  AutostartStatus,
  RuntimeHostControlAction,
  RuntimeHostLifecycleStatus,
  RuntimeHostOverview,
  RuntimeHostStatus,
  TrayChatActivityItem,
} from '../shared/runtime-host-types.js';

export type {
  ClientInstallation,
  ClientInstallationId,
  ClientInstallationInstallResult,
  ClientInstallationStatus,
} from '../shared/client-installations-types.js';

export type {
  CompleteOnboardingRequest,
  GetOnboardingSessionRequest,
  MarkOnboardingItemRequest,
  OnboardingAction,
  OnboardingActionId,
  OnboardingActionRequest,
  OnboardingActionResult,
  OnboardingItem,
  OnboardingItemId,
  OnboardingItemStatus,
  OnboardingSession,
  OnboardingStep,
  OnboardingStepId,
  OnboardingState,
} from '../shared/onboarding-types.js';

export type {
  FileSystemScope,
  WorkspaceFileEntry,
  WorkspaceFileCreateFolderRequest,
  WorkspaceFileCreateFolderResult,
  WorkspaceFileIndexRequest,
  WorkspaceFileIndexResult,
  WorkspaceFileKind,
  WorkspaceFileLaunchTarget,
  WorkspaceFileListRequest,
  WorkspaceFileListResult,
  WorkspaceFilePreviewRequest,
  WorkspaceFilePreviewResult,
  WorkspaceFileResolveRequest,
  WorkspaceFileResolveResult,
  WorkspaceFileWriteRequest,
  WorkspaceFileWriteResult,
} from '../shared/fs-types.js';

export type {
  PtyCreateOpts,
  PtyCreateResult,
  PtyReplayResult,
  PtyRestartResult,
  PtySessionInfo,
} from '../shared/terminal-types.js';

export type EditorId = 'vscode' | 'cursor' | 'zed' | 'sublime';

export type LaunchTarget =
  | { kind: 'local'; path: string }
  | {
      kind: 'ssh';
      host: string;
      user?: string;
      port?: number;
      configAlias?: string;
      remotePath: string;
    };

export type SSHHost = {
  name: string;
  hostname: string;
  user: string | null;
  port: number;
  identityFile: string | null;
};

export type SSHPickerSession = {
  sessionId: string;
};

export type SshBootstrapPhase =
  | 'checking'
  | 'detecting_platform'
  | 'resolving_artifact'
  | 'downloading_binary'
  | 'transferring_binary'
  | 'verifying_binary'
  | 'configuring'
  | 'warming_runtime'
  | 'authenticating'
  | 'starting'
  | 'ready';

export type SshBootstrapProgress = {
  hostId: string;
  phase: SshBootstrapPhase;
  message: string;
};

export type SshHostStateChanged = {
  hostId: string;
  label: string;
  status: RemoteHostConnectionStatus;
  connected: boolean;
  runtimeUrl: string | null;
  runtimeTransportToken: string | null;
  localPort: number | null;
  remotePort: number | null;
  generation: number;
  workspaceIds: string[];
  attempts: number;
  error: string | null;
  failure: RemoteHostFailure | null;
  connectedAt: number | null;
  logFilePath: string | null;
  notifyUser: boolean;
};

export type RestoreLastActiveWorkspaceResult = {
  status: 'restored' | 'deferred' | 'failed' | 'not_found';
  workspaceId?: string;
  error?: string;
};

export type AppRuntimeBootstrapResult = {
  authenticated: boolean;
  runtimeUrl: string | null;
};

export type WorkspaceSessionResult = {
  workspaceId: string;
  kind: 'local' | 'ssh';
  hostId: string | null;
  runtimeUrl: string | null;
  runtimeTransportToken: string | null;
  generation: number;
  workspaceIds: string[];
  connected: boolean;
};

export type ElectronAPI = {
  appShotOpenPicker: () => Promise<AppShotResult>;
  appShotCaptureSource: (request: AppShotCaptureRequest) => Promise<AppShotResult>;
  appShotOpenScreenRecordingSettings: () => Promise<AppShotPermissionActionResult>;
  windowKind: 'main' | 'ghost' | 'pet';
  /**
   * How browser tabs host their page: a main-process WebContentsView (default),
   * or a renderer `<webview>` (`ZOD_BROWSER_WEBVIEW=1`, under evaluation).
   */
  browserSurfaceMode: 'native' | 'webview';
  setDesktopPetVisible: (enabled: boolean, displayMode?: PetDisplayMode) => Promise<boolean>;
  openDesktopPetGhost: (view: 'chat' | 'catch-up') => Promise<boolean>;
  submitDesktopPetPrompt: (prompt: string | PetPrompt) => Promise<boolean>;
  setDesktopPetPanel: (panel: PetPanel) => Promise<boolean>;
  getDesktopPetPanel: () => Promise<PetPanel>;
  onDesktopPetPanel: (callback: (panel: PetPanel) => void) => () => void;
  openDesktopPetNotification: (target: { workspaceId: string; chatId: string }) => Promise<boolean>;
  dragDesktopPet: (phase: PetDragPhase) => void;
  moveDesktopPetBy: (step: { x: number; y: number }) => void;
  showDesktopPetMenu: (request: PetMenuRequest) => Promise<PetMenuAction | null>;
  resetDesktopPetPosition: () => Promise<boolean>;
  getDesktopPetActivity: () => Promise<PetActivity | null>;
  publishDesktopPetActivity: (activity: PetActivity) => void;
  publishDesktopPetStreamActivity: (activity: PetStreamActivity | null) => void;
  onDesktopPetActivity: (callback: (activity: PetActivity) => void) => () => void;
  listCodexPets: () => Promise<CodexPetSummary[]>;
  importCodexPet: (kind: 'zip' | 'folder') => Promise<CodexPetSummary | null>;
  loadCodexPet: (key: string) => Promise<CodexPetAsset>;
  getGhostModeShortcut: () => Promise<GhostModeShortcutSettings>;
  setGhostModeShortcut: (accelerator: string) => Promise<GhostModeShortcutSettings>;
  getGhostModeSnapshot: () => Promise<GhostModeSnapshot>;
  invokeGhostMode: () => Promise<void>;
  createFreshGhostChat: () => Promise<void>;
  claimGhostSubmission: (id: string) => Promise<boolean>;
  hideGhostMode: () => Promise<void>;
  resizeGhostMode: (request: GhostModeResizeRequest) => void;
  selectGhostChat: (chatId: string) => Promise<boolean>;
  continueGhostChatInDesktop: () => Promise<boolean>;
  onGhostModeSnapshot: (callback: (snapshot: GhostModeSnapshot) => void) => () => void;
  selectFolder: () => Promise<string | null>;
  selectScratchpadFolder: (workspaceId: string) => Promise<string | null>;
  resolveDroppedFilePath: (file: File) => string;
  getRecentFolders: () => Promise<string[]>;
  getCurrentFolder: () => Promise<string | null>;
  ensureAppRuntime: () => Promise<AppRuntimeBootstrapResult>;
  prepareWebClientSession: (webClientUrl: string) => Promise<{ ok: boolean; error?: string }>;
  getProfile: () => Promise<DesktopProfile>;
  /** Whether Zod is served where this machine is. Enforced by the auth
   *  service at token issuance; this is so the app can say so on launch. */
  importChromeCookies: () => Promise<ChromeCookieImportResult>;
  getBrowserCookieImportState: () => Promise<BrowserCookieImportState>;
  dismissBrowserCookieBanner: () => Promise<void>;
  getWebClientBridgePreloadPath: () => Promise<string>;
  restoreLastActiveWorkspace: () => Promise<RestoreLastActiveWorkspaceResult>;
  getClientIdentity: () => Promise<RuntimeClientIdentity>;
  getExperimentalFeatures: () => Promise<ExperimentalFeaturesSnapshot>;
  setExperimentalFeature: (
    id: ExperimentalFeatureId,
    enabled: boolean,
  ) => Promise<ExperimentalFeaturesSnapshot>;
  listSpaces: (appearance?: import('../shared/space-types.js').SpaceAppearanceMigration) => Promise<SpacesSnapshot>;
  createSshSpace: (request: import('../shared/space-types.js').CreateSshSpaceRequest) => Promise<import('../shared/space-types.js').SpaceSummary>;
  activateSpace: (spaceId: string) => Promise<SpaceActivationResult>;
  connectSpace: (spaceId: string) => Promise<SpaceActivationResult['endpoint']>;
  disconnectSpace: (request: import('../shared/space-types.js').SpaceLifecycleRequest) => Promise<SpacesSnapshot>;
  removeSpace: (request: import('../shared/space-types.js').SpaceLifecycleRequest) => Promise<SpacesSnapshot>;
  forceRestartSpace: (request: import('../shared/space-types.js').ForceRestartSpaceRequest) => Promise<SpaceActivationResult['endpoint']>;
  updateSpacePreferences: (spaceId: string, preferences: SpacePreferences) => Promise<SpacesSnapshot>;
  onSpacesChanged: (callback: (snapshot: SpacesSnapshot) => void) => () => void;
  /** Hand-off: what the target can receive, before the user confirms. */
  handoffPreflight: (request: import('../shared/handoff-types.js').HandoffPreflightRequest) => Promise<import('../shared/handoff-types.js').HandoffPreflight>;
  /** Move a Chat and its project to another Space; resolves once the Chat is there. */
  handoffStart: (request: import('../shared/handoff-types.js').HandoffStartRequest) => Promise<import('../shared/handoff-types.js').HandoffResult>;
  /** Stop a hand-off that has not reached the target yet; false when it is too late. */
  handoffCancel: (handoffId: string) => Promise<boolean>;
  onHandoffProgress: (callback: (progress: import('../shared/handoff-types.js').HandoffProgress) => void) => () => void;
  listLocalWorkspaces: () => Promise<DesktopWorkspaceSummary[]>;
  reconcileManagerWorkspaces: () => Promise<boolean>;
  openChatDeepLink: (request: import('../shared/chat-route.js').OpenChatDeepLinkRequest) => Promise<import('../shared/chat-route.js').OpenChatDeepLinkResult>;
  renameLocalWorkspace: (workspaceId: string, label: string) => Promise<DesktopWorkspaceSummary>;
  /** Applies a name and/or icon edit; `appearance: null` resets to the default. */
  updateLocalWorkspace: (workspaceId: string, patch: WorkspaceEditPatch) => Promise<DesktopWorkspaceSummary>;
  deleteLocalWorkspace: (
    workspaceId: string,
    request?: DeleteLocalWorkspaceRequest,
  ) => Promise<DeleteLocalWorkspaceResult>;
  /** The recycle bin's deleted projects, the most recently deleted first. */
  listRemovedLocalWorkspaces: () => Promise<DesktopRemovedWorkspaceSummary[]>;
  /** Puts a deleted project back, chats and all. */
  restoreRemovedLocalWorkspace: (workspaceId: string) => Promise<DesktopWorkspaceSummary>;
  /** Deletes a project in the recycle bin for good, with its chats. */
  purgeRemovedLocalWorkspace: (workspaceId: string) => Promise<void>;
  /** Swaps a project the runtime folded into another for the id its chats moved to. */
  followMovedWorkspace: (workspaceId: string) => Promise<string | null>;
  /** Projects main moved onto another id, so renderer state keyed by the old id can follow. */
  onWorkspacesMoved: (callback: (moves: Array<{ from: string; to: string }>) => void) => () => void;
  /** Recent project id changes, oldest first, for a renderer to replay as it starts. */
  listWorkspaceMoves: () => Promise<Array<{ from: string; to: string }>>;
  createWorktreeWorkspace: (
    sourceWorkspaceId: string,
    request: CreateWorktreeWorkspaceRequest,
    owner: SpaceRuntimeOwner,
  ) => Promise<DesktopWorkspaceSummary | RemoteWorkspaceConfig>;
  /** Give a worktree the Runtime already made this Space's navigation record,
   *  so its chats can be opened. Returns the workspace the folder resolves
   *  to, which is the one the Runtime already registered for it. */
  attachWorktreeWorkspace: (
    sourceWorkspaceId: string,
    workspaceRoot: string,
    label: string,
    owner: SpaceRuntimeOwner,
  ) => Promise<DesktopWorkspaceSummary | RemoteWorkspaceConfig>;
  platform: string;
  customTitleBar: boolean;
  minimizeWindow: () => Promise<void>;
  toggleMaximizeWindow: () => Promise<void>;
  closeWindow: () => Promise<void>;
  showWindowMenu: (label: string, x?: number, y?: number) => Promise<void>;
  isWindowMaximized: () => Promise<boolean>;
  onWindowMaximizedChange: (callback: (maximized: boolean) => void) => () => void;
  /** Tells the app menu the theme mode and the shortcuts its View menu shows. */
  setAppMenuState: (state: AppMenuState) => void;
  /** Tells the window its theme: native appearance and background colour. */
  setWindowTheme: (state: import('../shared/window-theme.js').WindowThemeState) => void;
  /** Runs a View menu command in this window; returns an unsubscribe. */
  onAppMenuCommand: (callback: (command: ViewMenuCommand) => void) => () => void;
  sendMessage: (message: unknown) => void;
  /** `restoreArchived` only when the user explicitly chose this folder. */
  initWorkspace: (workspacePath: string, label?: string | null, options?: { restoreArchived?: boolean }) => Promise<{ workspaceId: string }>;
  ensureDefaultWorkspace: (options: {
    category?: ExplorationWorkspaceCategory | null;
    owner: SpaceRuntimeOwner;
  }) => Promise<{ workspaceId: string; unavailableSkills?: string[]; upgradeRequiredSkills?: string[] }>;
  ensureNoProjectWorkspace: () => Promise<{ workspaceId: string }>;
  activateWorkspace: (workspaceId: string | null) => Promise<WorkspaceSessionResult | null>;
  getWorkspaceSession: (workspaceId: string) => Promise<WorkspaceSessionResult>;
  refreshWorkspaceGitStates: (workspaceIds: string[]) => Promise<Record<string, import('../shared/workspace-types.js').WorkspaceRepositoryState>>;
  refreshWorkspaceGitIdentity: (workspaceId: string) => Promise<WorkspaceGitIdentity | null>;
  refreshWorkspaceGitIdentities: (
    workspaceIds: string[],
  ) => Promise<Record<string, WorkspaceGitIdentity | null>>;
  retryNetworkCheck: () => Promise<boolean>;
  onHostMessage: (callback: (message: unknown) => void) => () => void;
  onDockControlCommand: (callback: (command: DockControlCommand) => void) => () => void;
  onCloseActivePanel: (callback: () => void) => () => void;
  onOpenNewPanel: (callback: () => void) => () => void;
  /** App keys pressed while a native browser view had focus, for replay on `window`. */
  onForwardedKey: (callback: (key: ForwardedKey) => void) => () => void;
  sendDockControlResult: (result: DockControlResult) => void;
  sendDockObservationEvent: (event: DockObservationEvent) => void;

  // Chat browser native view
  getBrowserLibrary: () => Promise<BrowserLibrarySnapshot>;
  getBrowserImportProfiles: () => Promise<BrowserImportProfile[]>;
  prepareBrowserImport: (request: BrowserImportRequest) => Promise<BrowserImportPreview | null>;
  applyBrowserImport: (token: string) => Promise<BrowserImportSummary>;
  cancelBrowserImport: (token: string) => Promise<void>;
  updateBrowserLibrary: (request: BrowserLibraryUpdate) => Promise<BrowserLibrarySnapshot>;
  onBrowserLibraryChanged: (callback: (snapshot: BrowserLibrarySnapshot) => void) => () => void;
  chatBrowserOpen: (request: ChatBrowserOpenRequest) => Promise<ChatBrowserSurface>;
  chatBrowserRegister: (request: ChatBrowserRegisterRequest) => Promise<ChatBrowserSurface>;
  chatBrowserSetBounds: (request: ChatBrowserBoundsRequest) => Promise<boolean>;
  chatBrowserNavigate: (request: ChatBrowserNavigateRequest) => Promise<ChatBrowserSurface | null>;
  chatBrowserBack: (browserId: string) => Promise<ChatBrowserSurface | null>;
  chatBrowserForward: (browserId: string) => Promise<ChatBrowserSurface | null>;
  chatBrowserReload: (browserId: string) => Promise<ChatBrowserSurface | null>;
  chatBrowserFocus: (request: Pick<ChatBrowserBoundsRequest, 'browserId' | 'rendererInstanceId'>) => Promise<boolean>;
  chatBrowserStop: (browserId: string) => Promise<ChatBrowserSurface | null>;
  chatBrowserSetZoom: (request: ChatBrowserZoomRequest) => Promise<ChatBrowserSurface | null>;
  chatBrowserFind: (request: ChatBrowserFindRequest) => Promise<ChatBrowserSurface | null>;
  chatBrowserStopFind: (request: ChatBrowserStopFindRequest) => Promise<ChatBrowserSurface | null>;
  chatBrowserCaptureScreenshot: (
    request: ChatBrowserCaptureScreenshotRequest,
  ) => Promise<ChatBrowserCaptureScreenshotResult>;
  chatBrowserDetach: (request: ChatBrowserDetachRequest) => Promise<boolean>;
  chatBrowserDestroyPane: (request: { paneId: string }) => Promise<number>;
  onChatBrowserState: (callback: (state: ChatBrowserSurface) => void) => () => void;
  onChatBrowserRequestFind: (
    callback: (payload: { browserId: string }) => void,
  ) => () => void;
  onChatBrowserCommand: (callback: (payload: { browserId: string; command: BrowserChromeCommand }) => void) => () => void;

  // Terminal PTY — writes are fire-and-forget for keystroke latency (VS Code pattern).
  ptyCreate: (id: string, opts: PtyCreateOpts) => Promise<PtyCreateResult>;
  ptyWrite: (id: string, data: string) => void;
  ptyResize: (id: string, cols: number, rows: number) => void;
  ptyKill: (id: string) => void;
  ptyList: (workspaceId?: string) => Promise<PtySessionInfo[]>;
  ptyReplay: (id: string) => Promise<PtyReplayResult>;
  ptyRename: (id: string, name: string) => Promise<PtySessionInfo | null>;
  ptyRestart: (id: string) => Promise<PtyRestartResult>;
  ptyDetach: (id: string) => Promise<PtySessionInfo | null>;
  ptyClearBuffer: (id: string) => Promise<PtySessionInfo | null>;
  onPtyData: (callback: (id: string, data: string) => void) => () => void;
  onPtyExit: (callback: (id: string, exitCode: number) => void) => () => void;
  onPtyStatus: (callback: (id: string, session: PtySessionInfo) => void) => () => void;

  // SSH config
  getDefaultSSHConfigPath: () => Promise<string>;
  listSSHHosts: (configPath?: string) => Promise<SSHHost[]>;
  selectSSHConfigFile: () => Promise<string | null>;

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
  }) => Promise<RemoteWorkspaceConfig>;
  renameRemoteWorkspace: (id: string, label: string) => Promise<RemoteWorkspaceWithStatus>;
  updateRemoteWorkspace: (id: string, patch: WorkspaceEditPatch) => Promise<RemoteWorkspaceWithStatus>;
  removeRemoteWorkspace: (id: string) => Promise<void>;
  listRemoteWorkspaces: () => Promise<RemoteWorkspaceWithStatus[]>;
  listRemoteHosts: () => Promise<RemoteHostWithStatus[]>;
  readRemoteHostConnectionLog: (id: string) => Promise<SSHConnectionLogReadResult>;
  connectRemoteHost: (id: string) => Promise<{
    hostId: string;
    runtimeUrl: string;
    runtimeTransportToken: string;
    generation: number;
    workspaceIds: string[];
  }>;
  checkRemoteHostHealth: (id: string) => Promise<{ healthy: boolean }>;
  disconnectRemoteHost: (id: string) => Promise<{ workspaceIds: string[] }>;
  connectRemoteWorkspace: (id: string) => Promise<{
    workspaceId: string;
    hostId: string;
    runtimeUrl: string;
    runtimeTransportToken: string;
    generation: number;
    workspaceIds: string[];
  }>;
  disconnectRemoteWorkspace: (id: string) => Promise<void>;
  sshPickerConnect: (opts: {
    host: string;
    user: string;
    port: number;
    identityFile?: string;
    configAlias?: string;
  }) => Promise<SSHPickerSession>;
  sshPickerSave: (opts: {
    sessionId: string;
    label: string;
    remoteRoot: string;
  }) => Promise<RemoteWorkspaceConfig>;
  sshPickerDispose: (sessionId: string) => Promise<void>;
  /** Remote runtime provisioning phases while an SSH workspace connects (main → renderer). */
  onSshBootstrapProgress: (
    callback: (progress: SshBootstrapProgress) => void,
  ) => () => void;
  onSshHostStateChanged: (
    callback: (state: SshHostStateChanged) => void,
  ) => () => void;

  // Desktop-specific state
  onDesktopState: (callback: (state: DesktopExtendedState) => void) => () => void;

  // Git — IPC (local + SSH via ControlMaster)
  gitStatus: (workspaceId: string) => Promise<GitStatus>;
  gitBranchInfo: (workspaceId: string) => Promise<BranchInfo>;
  gitFilePatch: (
    workspaceId: string,
    filePath: string,
    status: string,
    fullContext: boolean,
    comparisonRef?: string,
  ) => Promise<string>;
  gitFilePatchInfo: (
    workspaceId: string,
    filePath: string,
    status: string,
    fullContext: boolean,
    comparisonRef?: string,
  ) => Promise<GitFilePatch>;
  gitAllChangesPatch: (workspaceId: string) => Promise<GitPatchSummary>;
  gitBranches: (workspaceId: string) => Promise<BranchList>;
  gitCheckout: (workspaceId: string, branch: string) => Promise<void>;
  gitCreateBranch: (workspaceId: string, branch: string, baseRef?: string) => Promise<void>;
  gitLog: (workspaceId: string, count?: number) => Promise<GitCommit[]>;
  gitStageFiles: (workspaceId: string, files: string[]) => Promise<void>;
  gitUnstageFiles: (workspaceId: string, files: string[]) => Promise<void>;
  gitDiscardFiles: (workspaceId: string, files: GitDiscardFile[]) => Promise<void>;
  gitStageHunk: (workspaceId: string, hunkPatch: string, reverse?: boolean) => Promise<void>;
  gitCommit: (workspaceId: string, request: GitCommitRequest) => Promise<string>;
  gitPush: (workspaceId: string, request?: GitPushRequest) => Promise<void>;
  gitShip: (workspaceId: string, request: GitShipRequest) => Promise<GitShipResult>;
  gitWorktreeList: (workspaceId: string) => Promise<GitWorktree[]>;
  gitWorktreeCreate: (workspaceId: string, request: WorktreeCreateRequest) => Promise<GitWorktree>;
  gitWorktreeRemove: (workspaceId: string, request: WorktreeRemoveRequest) => Promise<void>;
  gitlabStatus: (workspaceId: string) => Promise<GitLabStatus>;
  gitlabCreateMergeRequest: (workspaceId: string, request: GitMergeRequestRequest) => Promise<{ url?: string; output: string }>;

  // MR Hub checkout — see apps/desktop/src/main/services/git/checkout-mr.ts
  // `hostId` selects an SSH host; omit it to check out on this machine.
  mrCheckoutStart: (request: Omit<import('zod-runtime-bindings/git').GitMrCheckoutRequest, 'legacyRoot'> & { hostId?: string; owner: import('../shared/space-types').SpaceRuntimeOwner }) => Promise<import('zod-runtime-bindings/git').GitMrCheckoutResult & {
    hostId: string | null;
    remote: boolean;
  }>;
  mrCheckoutCleanup: (args: { checkoutId: string; hostId?: string; owner: import('../shared/space-types').SpaceRuntimeOwner }) => Promise<{ ok: true }>;
  mrCheckoutAttach: (request: { owner: import('../shared/space-types').SpaceRuntimeOwner; hostId?: string; workspaceRoot: string; label: string }) => Promise<{ workspaceId: string; runtimeUrl: string }>;
  mrCheckoutList: (args?: { hostId?: string; cloneUrl?: string }) => Promise<import('zod-runtime-bindings/git').GitMrCheckoutLocation[]>;
  mrCheckoutTargets: () => Promise<Array<{
    hostId?: string;
    label: string;
    kind: 'local' | 'ssh';
    connected?: boolean;
  }>>;
  gitlabProjectImport: (request: {
    owner: { accountId: string; runtimeUrl: string; generation: number };
    target: { kind: 'local' } | { kind: 'ssh'; hostId: string };
    configuredGitlabUrl: string;
    cloneUrl: string;
    cloneRoot: string;
    projectPath: string;
    projectName: string;
    token: string;
  }) => Promise<{ workspaceId: string; kind: 'local' | 'ssh' }>;

  // Filesystem — IPC
  fsCreateFolder: (request: WorkspaceFileCreateFolderRequest) => Promise<WorkspaceFileCreateFolderResult>;
  fsListChildren: (request: WorkspaceFileListRequest) => Promise<WorkspaceFileListResult>;
  fsInvalidateWorkspaceIndex: (workspaceId: string) => Promise<void>;
  fsIndexWorkspace: (request: WorkspaceFileIndexRequest) => Promise<WorkspaceFileIndexResult>;
  fsPreviewFile: (request: WorkspaceFilePreviewRequest) => Promise<WorkspaceFilePreviewResult>;
  fsWriteFile: (request: WorkspaceFileWriteRequest) => Promise<WorkspaceFileWriteResult>;
  fsResolvePath: (request: WorkspaceFileResolveRequest) => Promise<WorkspaceFileResolveResult>;
  openInVscode: (path: string) => Promise<{ ok: boolean; error?: string }>;
  revealPath: (path: string) => Promise<{ ok: boolean; error?: string }>;
  /** Select the file or folder in Finder / Explorer instead of opening it. */
  showItemInFolder: (path: string) => Promise<{ ok: boolean; error?: string }>;
  openExternalUrl: (url: string) => Promise<{ ok: boolean; error?: string }>;
  /** Theme search only: open-vsx.org, checked hop by hop in the main process. */
  openVsxFetch: (request: OpenVsxFetchRequest) => Promise<OpenVsxFetchResult>;
  detectEditors: () => Promise<Record<EditorId, boolean>>;
  launchEditor: (id: EditorId, target: LaunchTarget) => Promise<{ ok: boolean; error?: string }>;

  // Developer / debug
  getDebugInfo: () => Promise<DebugInfo>;
  getRuntimeHealth: () => Promise<RuntimeHealthResponse | null>;
  getSshTunnelInfo: () => Promise<TunnelInfo[]>;
  listRuntimeManagerInstances: () => Promise<RuntimeManagerOverview>;
  /**
   * One of an instance's logs, named by its current file (`runtime.log`,
   * `mcp.log`): this start's by default, or an earlier start's `<name>.<started>.log`.
   */
  readRuntimeManagerLog: (
    instanceId: string,
    log: string,
    fileName?: string,
  ) => Promise<RuntimeManagerLogReadResult>;
  /** A runtime log's file for this start and for earlier ones; empty for logs not kept per start. */
  listRuntimeLogFiles: (instanceId: string, log: string) => Promise<LaunchLogFile[]>;
  /** `main.log` (this launch) by default, or an earlier launch's `main.<started>.log`. */
  readRuntimeManagerElectronLog: (fileName?: string) => Promise<RuntimeManagerElectronLogReadResult>;
  listDesktopLogFiles: () => Promise<LaunchLogFile[]>;
  getRuntimeHostOverview: () => Promise<RuntimeHostOverview>;
  controlRuntimeHost: (action: RuntimeHostControlAction) => Promise<RuntimeHostStatus>;
  setRuntimeHostStartAtLogin: (enabled: boolean) => Promise<AutostartStatus>;
  updateTrayUnreadChats: (chats: TrayChatActivityItem[], userId: string, revision: number) => void;
  listAppIssues: () => Promise<AppIssue[]>;
  dismissAppIssue: (id: string) => Promise<boolean>;
  clearAppIssues: () => Promise<void>;
  reportAppIssue: (issue: AppIssueInput) => Promise<AppIssue>;
  onAppIssue: (callback: (event: AppIssueEvent) => void) => () => void;
  /**
   * Run an `AppIssueAction` by id. Routes to the main-process action-handler
   * registry. The renderer just displays the action's `label` and dispatches
   * here — there is no client-side switch on action ids.
   */
  runIssueAction: (request: {
    id: AppIssueActionId;
    issueId?: string | null;
    payload?: Record<string, unknown>;
  }) => Promise<AppIssueActionResult>;

  // Onboarding / tours
  initialRoute: string;
  getOnboardingSession: (request?: GetOnboardingSessionRequest) => Promise<OnboardingSession>;
  runOnboardingAction: (request: OnboardingActionRequest) => Promise<OnboardingActionResult>;
  markOnboardingItem: (request: MarkOnboardingItemRequest) => Promise<OnboardingSession>;
  completeOnboarding: (request?: CompleteOnboardingRequest) => Promise<OnboardingState>;
  resetOnboarding: () => Promise<OnboardingState>;
  markTourSeen: (tourId: string, completed?: boolean) => Promise<OnboardingState>;
  resetTours: () => Promise<OnboardingState>;
  getPendingAppLifecycleNotification: () => Promise<AppLifecycleNotification | null>;
  markAppLifecycleNotificationShown: (id: string) => Promise<void>;

  // Client installations
  listClientInstallations: () => Promise<ClientInstallation[]>;
  installClientInstallation: (id: ClientInstallationId) => Promise<ClientInstallationInstallResult>;

  // AI Apps MCP cross-install
  detectAiApps: () => Promise<AiApp[]>;
  readAppMcpConfig: (appId: AiAppId) => Promise<Record<string, AiMcpServerEntry>>;
  installMcpToApps: (appIds: AiAppId[], alias: string, entry: AiMcpServerEntry) => Promise<void>;
  uninstallMcpFromApp: (appId: AiAppId, alias: string) => Promise<void>;
  getInstalledAppsForAlias: (alias: string) => Promise<AiAppId[]>;

  // Version incompatibility (renderer → main)
  reportVersionIncompatible: (message: string) => void;

  // Native desktop notifications
  notifyNotification: (request: NativeNotificationRequest) => void;

  // Auto-update
  updaterCheckNow: (options?: { userInitiated?: boolean; startPeriodic?: boolean }) => Promise<void>;
  updaterInstall: (version: string, channel?: string) => Promise<void>;
  updaterSimulate: (state: UpdaterSimulationState) => Promise<void>;
  onUpdaterChecking: (callback: (info: { userInitiated?: boolean }) => void) => () => void;
  onUpdaterAvailable: (
    callback: (info: { version: string; staged: boolean; userInitiated?: boolean }) => void,
  ) => () => void;
  onUpdaterInstalling: (
    callback: (info: { version: string; percent?: number; userInitiated?: boolean }) => void,
  ) => () => void;
  onUpdaterError: (callback: (info: { message: string; userInitiated?: boolean }) => void) => () => void;
  onUpdaterNotAvailable: (callback: (info: { version: string; userInitiated?: boolean }) => void) => () => void;
  onUpdaterReset: (callback: () => void) => () => void;
};

export type RemoteWorkspaceConfig = {
  id: string;
  kind: 'ssh';
  workspaceRoot: string;
  workspaceKey: string;
  label: string;
  host: string;
  user: string;
  port: number;
  remoteRoot: string;
  identityFile?: string;
  configAlias?: string;
  createdAt: string;
  updatedAt: string;
  /** User-chosen sidebar icon/color. Absent means the default folder. */
  appearance?: WorkspaceAppearance;
};

export type RemoteWorkspaceWithStatus = RemoteWorkspaceConfig & {
  /** Query-time Runtime data, never persisted in the navigation record. */
  worktree?: import('zod-runtime-bindings/git').RuntimeWorktreeDescriptor | null;
  gitIdentity?: WorkspaceGitIdentity | null;
  gitError?: string | null;
  connected: boolean;
  runtimeUrl: string | null;
};

export type RemoteHostConnectionStatus =
  | 'idle'
  | 'connecting'
  | 'connected'
  | 'unreachable'
  | 'runtime_failed';

export type RemoteHostFailureKind =
  | 'network'
  | 'runtime_install'
  | 'runtime_authentication'
  | 'runtime_startup'
  | 'runtime_incompatible'
  | 'unknown';

export type RemoteHostFailure = {
  kind: RemoteHostFailureKind;
  code: string;
  phase: 'check' | 'install' | 'auth' | 'start';
  message: string;
  retryable: boolean;
  interactiveAuthRequired?: boolean;
  /** The host refused every key and wants a password. Unlike the other
   *  interactive cases, this one cannot be answered in the terminal: Windows
   *  has no ControlMaster, so the tunnel authenticates again on its own. */
  requestId?: string;
};

export type RemoteHostWithStatus = {
  id: string;
  label: string;
  host: string;
  user: string;
  port: number;
  identityFile?: string;
  configAlias?: string;
  status: RemoteHostConnectionStatus;
  connected: boolean;
  runtimeUrl: string | null;
  localPort: number | null;
  remotePort: number | null;
  generation: number;
  attempts: number;
  error: string | null;
  failure: RemoteHostFailure | null;
  connectedAt: number | null;
  logFilePath: string | null;
  workspaces: RemoteWorkspaceWithStatus[];
};

export type SSHConnectionLogReadResult = {
  path: string;
  content: string;
  sizeBytes: number;
  modifiedAtMs: number;
  truncated: boolean;
};

/* ─── Desktop-specific types (not in shared protocol) ─── */

export type AppLifecyclePhase = 'uninitialized' | 'runtime_installing' | 'runtime_starting' | 'runtime_ready' | 'authenticated' | 'runtime_error';
export type RuntimeSupervisorStatus = 'idle' | 'monitoring' | 'unhealthy' | 'restarting' | 'repair_required';

export type AuthFlowStatus =
  | 'idle'              // No login flow in progress
  | 'starting_runtime'  // Runtime bootstrap needed before login
  | 'opening_browser'   // Fetching auth URL / opening OAuth page
  | 'waiting'           // Waiting for OAuth callback
  | 'timeout'           // OAuth timed out
  | 'error';            // Login flow failed

export type AuthFlowState = {
  status: AuthFlowStatus;
  message: string | null;
};

export type RuntimeSetupProgress = {
  delayed?: boolean;
  startupPhase?: string;
  phase: 'idle' | 'staging' | 'warming' | 'spawning' | 'waiting_for_process' | 'checking_health' | 'checking_ready' | 'ready' | 'failed';
  message: string;
  updatedAt: number;
};

export type DesktopExtendedState = {
  lifecyclePhase: AppLifecyclePhase;
  experimentalFeatures: ExperimentalFeaturesSnapshot;
  customLlmProvidersSupported: boolean;
  sshAvailable: boolean;
  isFullScreen: boolean;
  runtimeSupervisorStatus: RuntimeSupervisorStatus;
  runtimeRestartAttempt: number;
  runtimeNextRetryAt: number | null;
  runtimeLastIssue: string | null;
  gatewayReachable: boolean;
  connectivity: DesktopConnectivityStatus | null;
  /** Set when the runtime rejects us with client_version_incompatible (409). */
  updateRequired: string | null;
  /** Host-owned auth flow state — source of truth for login progress/errors. */
  authFlow: AuthFlowState;
  webClientUrl: string | null;
  /** In-flight packaged runtime setup progress surfaced during onboarding. */
  runtimeSetupProgress: RuntimeSetupProgress;
};

export type IpcLogEntry = {
  ts: number;
  dir: 'in' | 'out';
  type: string;
};

export type DebugWorkspaceSession = {
  workspaceId: string;
  kind: 'local' | 'ssh';
  runtimeUrl: string | null;
  connected: boolean;
  label: string;
  workspacePath: string;
};

export type DebugChatState = {
  key: string;
  chatId: string;
  workspaceId: string;
  messageCount: number;
  lineCount: number;
  isStreaming: boolean;
  streamId: string | null;
  lastSeq: number;
  idleMs: number;
};

export type RuntimeLogEntry = {
  ts: number;
  stream: 'stdout' | 'stderr' | 'file';
  text: string;
};

export type DebugInfo = {
  runtime: {
    phase: AppLifecyclePhase;
    runtimeUrl: string | null;
    runtimeStatus: string;
    runtimeError: string | null;
  };
  workspaceSessions: DebugWorkspaceSession[];
  chatStates: DebugChatState[];
  stream: {
    activeStreamKeys: string[];
    socketConnections: Array<{ runtimeUrl: string; connected: boolean }>;
  };
  user: { id: string; username: string } | null;
  mcpServers: unknown[];
  ipcLog: IpcLogEntry[];
  runtimeLog: RuntimeLogEntry[];
};

export type RuntimeHealthResponse = {
  ok: boolean;
  version: string;
  pid: number;
  uptime: number;
  scope_user_id: string | null;
  api_version: number;
  features: Record<string, boolean>;
};

export type TunnelInfo = {
  id: string;
  localPort: number;
  host: string;
  user: string;
  sshPort: number;
  remotePort: number;
  state: 'connecting' | 'connected' | 'disconnected' | 'error';
  error?: string;
};

// ── AI Apps ───────────────────────────────────────────────────────────────────

export type AiAppId = 'claude-code' | 'cursor' | 'codex' | 'continue';

export type AiApp = {
  id: AiAppId;
  name: string;
  icon: string;
  configPath: string;
  installed: boolean;
};

export type AiMcpServerEntry = {
  command?: string;
  args?: string[];
  env?: Record<string, string>;
  url?: string;
};
