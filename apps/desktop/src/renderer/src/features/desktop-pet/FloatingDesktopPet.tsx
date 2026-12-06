import { lazy, Suspense, useCallback, useEffect, useMemo, useState } from 'react';
import { useShallow } from 'zustand/react/shallow';
import { ErrorBoundary } from 'react-error-boundary';
import type { PetActivity, PetNotification } from '@shared/desktop-pet-types';
import type { GhostModeSnapshot } from '@shared/ghost-mode-types';
import { mergePetStreamActivity } from '@shared/pet-activity';
import { getElectronAPI } from '@/lib/rpc';
import { useHostWorkspaces, useUser } from '@/providers/host-state-provider';
import { useRendererPreferencesStore } from '@/state/preferences-store';
import type { FloatingPetWindow } from './PetSurface';
import { useChatStreamStore } from '@/features/chat/state/chat-stream-store';
import { projectPetStreamActivity } from './pet-notifications';
import { showsMascot } from './pet-model';

const PetSurface = lazy(() => import('./PetSurface'));
const PetChatPanel = lazy(() => import('./PetChatPanel').then((module) => ({ default: module.PetChatPanel })));
const floatingWindow: FloatingPetWindow = {
  drag: (phase) => getElectronAPI().dragDesktopPet(phase),
  moveBy: (step) => getElectronAPI().moveDesktopPetBy(step),
  resetPosition: () => { void getElectronAPI().resetDesktopPetPosition(); },
  showMenu: (request) => getElectronAPI().showDesktopPetMenu(request),
  setPanel: (panel) => getElectronAPI().setDesktopPetPanel(panel),
  onPanel: (callback) => getElectronAPI().onDesktopPetPanel(callback),
  getPanel: () => getElectronAPI().getDesktopPetPanel(),
};

export function FloatingDesktopPet() {
  const user = useUser();
  const workspaces = useHostWorkspaces();
  const preference = useRendererPreferencesStore((state) => state.desktopPet);
  const onChange = useRendererPreferencesStore((state) => state.patchDesktopPet);
  const [activity, setActivity] = useState<PetActivity>({ working: false, completedTurn: 0 });
  const [snapshot, setSnapshot] = useState<GhostModeSnapshot>({ status: 'idle' });
  // Pet chats stream in this renderer, not necessarily in the main window.
  // Reuse live state without joining a second stream. A separate, scoped IPC
  // lets main validate notification navigation without trusting global writes.
  const localSource = useChatStreamStore(useShallow((state) => ({
    chatsById: state.chatsById,
    pendingDeferredByChatId: state.pendingDeferredByChatId,
    planReviewStateByChatId: state.planReviewStateByChatId,
    activeStreamingChatIds: state.activeStreamingChatIds,
  })));
  const localActivity = useMemo(() => snapshot.status === 'ready' && snapshot.invocation.userId === user?.id
    ? projectPetStreamActivity(snapshot.invocation, localSource, workspaces) : null,
  [snapshot, user?.id, localSource, workspaces]);
  const projectedActivity = useMemo(() => mergePetStreamActivity(activity, localActivity), [activity, localActivity]);
  const workingTaskCount = projectedActivity.workingChatKeys?.length ?? 0;
  const enabled = Boolean(user?.id && showsMascot(preference));
  const renderConversation = useCallback((active: boolean) =>
    <Suspense fallback={null}><PetChatPanel active={active} /></Suspense>, []);
  const openNotification = useCallback((row: PetNotification) => row.workspaceId
    ? getElectronAPI().openDesktopPetNotification({ workspaceId: row.workspaceId, chatId: row.chatId })
    : Promise.resolve(false), []);
  const submitPrompt = useCallback(async (text: string, files: readonly File[]) => getElectronAPI().submitDesktopPetPrompt({
    text, attachments: await Promise.all(files.map(async (file) => ({
      name: file.name, type: file.type, bytes: new Uint8Array(await file.arrayBuffer()),
    }))),
  }), []);
  const openGhost = useCallback(() => {
    void getElectronAPI().openDesktopPetGhost('chat').catch((error) => {
      console.warn('[desktop-pet] Unable to open Pet', error);
    });
  }, []);

  useEffect(() => {
    const api = getElectronAPI();
    let current = true;
    let receivedEvent = false;
    const dispose = api.onDesktopPetActivity((next) => {
      receivedEvent = true;
      setActivity(next);
    });
    void api.getDesktopPetActivity().then((initial) => {
      if (current && !receivedEvent && initial) setActivity(initial);
    });
    return () => { current = false; dispose(); };
  }, []);

  useEffect(() => {
    const api = getElectronAPI();
    let current = true;
    let receivedEvent = false;
    const dispose = api.onGhostModeSnapshot((next) => { receivedEvent = true; setSnapshot(next); });
    void api.getGhostModeSnapshot().then((initial) => {
      if (current && !receivedEvent) setSnapshot(initial);
    });
    return () => { current = false; dispose(); };
  }, []);

  useEffect(() => {
    getElectronAPI().publishDesktopPetStreamActivity(localActivity);
  }, [localActivity]);

  useEffect(() => () => { getElectronAPI().publishDesktopPetStreamActivity(null); }, []);

  useEffect(() => {
    void getElectronAPI().setDesktopPetVisible(enabled, preference.displayMode);
  }, [enabled, preference.displayMode]);

  if (!user?.id) return null;
  return (
    <ErrorBoundary fallback={null} onError={() => { void getElectronAPI().setDesktopPetVisible(false); }}>
      <Suspense fallback={null}>
        <PetSurface preference={preference} onChange={onChange}
          mascotVisible={enabled}
          renderConversation={renderConversation}
          working={projectedActivity.working} workingTaskCount={workingTaskCount}
          activityKnown={projectedActivity.activityKnown}
          waitingForInput={(projectedActivity.notifications?.waiting.length ?? 0) > 0} completedTurn={projectedActivity.completedTurn}
          unreadCount={projectedActivity.unreadCount ?? 0}
          notifications={projectedActivity.notifications}
          onOpenNotification={openNotification} onSubmitPrompt={submitPrompt}
          onOpenGhost={openGhost}
          floatingWindow={floatingWindow} />
      </Suspense>
    </ErrorBoundary>
  );
}
