import { app, type BrowserWindow } from 'electron';
import type { BrowserLibraryService } from '../services/browser/BrowserLibraryService.js';
import type { BrowserImportService } from '../services/browser/BrowserImportService.js';
import { registerBrowserImportIpc } from './browser-import.js';
import type Store from 'electron-store';
import type { DesktopStoreSchema } from '../config/store.js';
import type { ChatBrowserService } from '../services/browser/index.js';
import type { IssueStore } from '../issues/issue-store.js';
import type { FilesystemService } from '../services/filesystem.js';
import type { GitServices } from '../services/git.js';
import type { OnboardingService } from '../services/onboarding/index.js';
import type { RouteService } from '../services/route/index.js';
import type { SSHService } from '../ssh/service.js';
import type { SpaceManager } from '../spaces/space-manager.js';
import type { Orchestrator } from '../workspaces/orchestrator.js';
import type { AutostartController } from '../app/autostart.js';
import type { TrayChatActivityItem } from '../../shared/runtime-host-types.js';
import type { GhostModeController } from '../app/ghost-mode.js';
import type { DesktopPetWindowController } from '../app/desktop-pet-window.js';
import { registerAiAppsIpc } from './ai-apps.js';
import { registerAppShotIpc } from './app-shot.js';
import { registerAuthBridgeIpc } from './auth-bridge.js';
import { registerClientInstallationsIpc } from './client-installations.js';
import { registerDeveloperIpc } from './developer.js';
import { registerEditorsIpc } from './editors.js';
import { registerExperimentalFeaturesIpc } from './experimental-features.js';
import { registerFilesystemIpc } from './filesystem.js';
import { registerChatBrowserIpc } from './browser.js';
import { registerGitIpc } from './git.js';
import { registerGitlabProjectImportIpc } from './gitlab-project-import.js';
import { registerGhostModeIpc } from './ghost-mode.js';
import { registerHandoffIpc } from './handoff.js';
import { registerDesktopPetIpc } from './desktop-pet.js';
import { registerMrCheckoutIpc } from './mr-checkout.js';
import { registerOnboardingIpc } from './onboarding.js';
import { registerOpenVsxIpc } from './open-vsx.js';
import { registerNotificationIpc } from './notifications.js';
import { registerProfileIpc } from './profile.js';
import { registerPtyIpc } from './pty.js';
import { registerRouteIpc } from './route.js';
import { registerRuntimeManagerIpc } from './runtime-manager.js';
import { registerShellIpc } from './shell.js';
import { registerSshIpc } from './ssh.js';
import { registerTrayIpc } from './tray.js';
import { registerSpacesIpc } from './spaces.js';
import { registerWindowControlsIpc } from './window-controls.js';
import { registerExplorationWorkspaceIpc } from './workspace-exploration.js';
import { registerWorkspaceIpc } from './workspace.js';
import { registerWorktreeWorkspaceIpc } from './worktree-workspace.js';
import type { AppShotService } from '../services/app-shot/AppShotService.js';

export type IpcDeps = {
  orchestrator: Orchestrator;
  sshService: SSHService;
  spaceManager: SpaceManager;
  chatBrowserService: ChatBrowserService;
  browserLibrary: BrowserLibraryService;
  browserImporter: BrowserImportService;
  gitService: GitServices;
  filesystemService: FilesystemService;
  onboardingService: OnboardingService;
  routeService: RouteService;
  issueStore: IssueStore;
  store: Store<DesktopStoreSchema>;
  getWindow: () => BrowserWindow | null;
  ensureWindow: () => BrowserWindow | null;
  autostartController: AutostartController;
  setTrayUnreadChats: (chats: TrayChatActivityItem[]) => void;
  appShotService: AppShotService;
  ghostModeController: GhostModeController;
  desktopPetWindowController: DesktopPetWindowController;
  openChatInDesktop: (workspaceId: string, chatId: string) => void;
};

export function registerAllIpc(deps: IpcDeps): void {
  const disposeAppShotIpc = registerAppShotIpc(deps.appShotService, {
    getMainWindow: deps.getWindow,
    getPetWindow: () => deps.desktopPetWindowController.getWindow(),
    getUserId: () => deps.orchestrator.getAuthenticatedUserId(),
    onUserChanged: (listener) => deps.orchestrator.onAuthenticatedUserChanged(listener),
  });
  app.once('will-quit', disposeAppShotIpc);
  registerGhostModeIpc(deps.ghostModeController, {
    openChatInDesktop: deps.openChatInDesktop,
  });
  registerDesktopPetIpc(deps.desktopPetWindowController, deps.ghostModeController, deps.getWindow);
  registerWorkspaceIpc(deps.orchestrator, deps.store, deps.issueStore, deps.gitService);
  registerExplorationWorkspaceIpc(deps.orchestrator, deps.store);
  registerAuthBridgeIpc(deps.orchestrator);
  registerProfileIpc(deps.orchestrator);
  registerExperimentalFeaturesIpc(deps.orchestrator);
  registerPtyIpc(deps.getWindow, deps.issueStore, deps.orchestrator);
  registerSshIpc(deps.orchestrator, deps.sshService);
  registerSpacesIpc(deps.spaceManager, deps.orchestrator);
  registerHandoffIpc({
    orchestrator: deps.orchestrator,
    sshService: deps.sshService,
    spaceManager: deps.spaceManager,
    store: deps.store,
    getWindow: deps.getWindow,
  });
  registerDeveloperIpc(deps.orchestrator);
  registerRuntimeManagerIpc({
    orchestrator: deps.orchestrator,
    autostartController: deps.autostartController,
    store: deps.store,
  });
  registerTrayIpc(deps.setTrayUnreadChats, {
    onUserChanged: (listener) => deps.orchestrator.onAuthenticatedUserChanged(listener),
    getUserId: () => deps.orchestrator.getAuthenticatedUserId(),
    getMainWindow: deps.getWindow,
    getPetWindow: () => deps.desktopPetWindowController.getWindow(),
  });
  registerOnboardingIpc(deps.onboardingService, deps.orchestrator);
  registerNotificationIpc({
    getWindow: deps.getWindow,
    ensureWindow: deps.ensureWindow,
    routeService: deps.routeService,
  });
  registerClientInstallationsIpc();
  registerRouteIpc(deps.routeService);
  registerAiAppsIpc();
  registerChatBrowserIpc(deps.chatBrowserService, deps.store, deps.browserLibrary);
  registerBrowserImportIpc(deps.browserImporter, deps.getWindow);
  registerGitIpc(deps.gitService);
  registerWorktreeWorkspaceIpc(
    deps.orchestrator,
    deps.sshService,
    deps.store,
  );
  registerMrCheckoutIpc(deps.sshService, deps.orchestrator);
  registerGitlabProjectImportIpc(deps.sshService, deps.orchestrator);
  registerFilesystemIpc(deps.filesystemService);
  registerEditorsIpc(deps.issueStore);
  registerShellIpc(deps.issueStore);
  registerOpenVsxIpc();
  registerWindowControlsIpc();
}
