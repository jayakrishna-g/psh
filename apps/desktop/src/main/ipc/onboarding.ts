import { ipcMain } from 'electron';
import { IPC } from '../../shared/channels.js';
import type {
  CompleteOnboardingRequest,
  GetOnboardingSessionRequest,
  MarkOnboardingItemRequest,
  OnboardingActionRequest,
} from '../../shared/onboarding-types.js';
import type { OnboardingService } from '../services/onboarding/index.js';
import type { Orchestrator } from '../workspaces/orchestrator.js';

export function registerOnboardingIpc(onboarding: OnboardingService, orchestrator: Orchestrator): void {
  ipcMain.handle(IPC.getOnboardingSession, (_event, request?: GetOnboardingSessionRequest) =>
    onboarding.getSession({ preview: Boolean(request?.preview) }));
  ipcMain.handle(IPC.runOnboardingAction, (_event, request: OnboardingActionRequest) =>
    onboarding.runAction(request));
  ipcMain.handle(IPC.markOnboardingItem, (_event, request: MarkOnboardingItemRequest) =>
    onboarding.markItem(request));
  ipcMain.handle(IPC.completeOnboarding, (_event, request?: CompleteOnboardingRequest) =>
    onboarding.complete(request ?? {}));
  ipcMain.handle(IPC.resetOnboarding, () => onboarding.reset());
  ipcMain.handle(IPC.markTourSeen, (_event, { tourId, completed }: { tourId: string; completed?: boolean }) =>
    onboarding.markTourSeen(tourId, completed));
  ipcMain.handle(IPC.resetTours, () => onboarding.resetTours());
  ipcMain.handle(IPC.getPendingAppLifecycleNotification, () =>
    onboarding.getPendingAppLifecycleNotification());
  ipcMain.handle(IPC.markAppLifecycleNotificationShown, (_event, { id }: { id: string }) =>
    onboarding.markAppLifecycleNotificationShown(id));
}
