import { createContext, useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { useRouter } from '@tanstack/react-router';
import { useQueryClient } from '@tanstack/react-query';
import type { SpaceSummary, SpacesSnapshot } from '@shared/space-types';
import { useActiveSpace } from '@/providers/space-provider';
import { useUser } from '@/providers/host-state-provider';
import { queryKeys } from '@/lib/query-keys';
import { getElectronAPI } from '@/lib/rpc';
import { createSpaceViewStore, workingView } from './space-view-state';
import { createMrChatSession } from '@/features/mr-hub/lib/mr-chat-session';
import { SpaceConnectionDialog } from './components/SpaceConnectionDialog';

type SpaceDestination = { href: string; replace?: boolean };
type ConnectionPresentation = { showConnectionDialog?: boolean; restoreFocus?: boolean; forceActivation?: boolean };

type SpaceNavigation = {
  viewStore: ReturnType<typeof createSpaceViewStore>;
  mrChatSession: ReturnType<typeof createMrChatSession>;
  selectSpace: (id: string, signal?: AbortSignal, destination?: SpaceDestination, presentation?: ConnectionPresentation) => Promise<SpaceSummary | null>;
  captureSelection: () => () => boolean;
  isNavigating: boolean;
  /** A switch's connection is on screen: in this provider's dialog, or in the surface that started it. */
  isConnectionPresented: boolean;
};
const Context = createContext<SpaceNavigation | null>(null);

/** One navigation owner for footer, keyboard, inline picker and machine creation. */
export function SpaceNavigationProvider({ children }: { children: ReactNode }) {
  const router = useRouter();
  const queryClient = useQueryClient();
  const { snapshot, activateSpace, forceRestartSpace, activatingSpaceId, isReady } = useActiveSpace();
  const user = useUser();
  const session = useMemo(() => ({
    views: createSpaceViewStore(), mrChats: createMrChatSession(queryClient), sequence: 0, pending: 0, owner: null as string | null, mounted: true,
    focus: new Map<string, HTMLElement>(), focusIntent: null as { spaceId: string; sequence: number } | null,
    // The SSH attempt selectSpace started last, and the newest one its
    // connection state has committed. A queued snapshot can render the new
    // active Space before that state commits; the attempt still owns it then.
    attempt: null as { spaceId: string; sequence: number } | null, committedAttempt: 0,
  }), [queryClient, user?.id]);
  const currentSession = useRef(session);
  currentSession.current = session;
  const [navigation, setNavigation] = useState<typeof session | null>(null);
  const [connection, setConnection] = useState<{ owner: typeof session; sequence: number; target: SpaceSummary; pending: boolean; error: string | null; failedDisconnected: boolean; shown: boolean } | null>(null);
  const latestSnapshot = useRef(snapshot);
  latestSnapshot.current = snapshot;
  const readSnapshot = useCallback(() => queryClient.getQueryData<SpacesSnapshot>(queryKeys.accountSpaces(user?.id)) ?? latestSnapshot.current, [queryClient, user?.id]);
  useEffect(() => {
    session.mounted = true;
    return () => { session.mounted = false; session.sequence += 1; };
  }, [session]);
  const captureSelection = useCallback(() => {
    const captured = currentSession.current;
    const sequence = captured.sequence;
    return () => captured.mounted && currentSession.current === captured && captured.sequence === sequence;
  }, []);

  useEffect(() => queryClient.getQueryCache().subscribe(event => {
    if (event.type !== 'updated') return;
    const [kind, accountId, , service] = event.query.queryKey;
    if (kind === 'space-integration-revision' && accountId === user?.id && service === 'gitlab') {
      // Includes hidden/unmounted chats, not only the currently visible page.
      session.mrChats.getState().pruneCredentials();
    }
  }), [queryClient, session, user?.id]);

  useEffect(() => {
    if (isReady) {
      session.views.getState().prune(snapshot.spaces);
      session.mrChats.getState().prune(snapshot.spaces);
      for (const id of session.focus.keys()) if (!snapshot.spaces.some(space => space.id === id)) session.focus.delete(id);
    }
  }, [isReady, session, snapshot.spaces]);

  const selectSpace = useCallback(async (id: string, signal?: AbortSignal, destination?: SpaceDestination, presentation?: ConnectionPresentation) => {
    if (signal?.aborted) return null;
    if (!isReady) return null;
    if (!queryClient.getQueryData(queryKeys.accountSpaces(user?.id))) return null;
    const selected = readSnapshot();
    const existing = selected.spaces.find(space => space.id === id);
    const existingView = destination && existing ? workingView(existing, destination.href) : null;
    if (destination && existing && !existingView) throw new Error('This view does not belong to the requested Space.');
    if (!presentation?.forceActivation && existing?.connected && selected.activeSpaceId === id
      && !session.pending && !activatingSpaceId) {
      // Changing pages on this machine is not a new execution-environment
      // selection. Keep admitted project/MR/Harness work on its current owner.
      if (existingView) await router.navigate({ href: existingView.href, replace: destination?.replace });
      return existing;
    }
    const sequence = ++session.sequence;
    const isCurrent = () => session.mounted && currentSession.current === session && session.sequence === sequence && !signal?.aborted;
    let current = readSnapshot();
    let target = current.spaces.find(space => space.id === id);
    // Creation can finish before its pushed snapshot reaches the renderer.
    if (!target) {
      const refreshed = await getElectronAPI().listSpaces();
      if (!isCurrent()) return null;
      target = refreshed.spaces.find(space => space.id === id);
      if (!target) throw new Error(`Space ${id} was not found.`);
      current = readSnapshot();
    }
    if (!isCurrent()) return null;
    const view = destination ? workingView(target, destination.href) : null;
    if (destination && !view) throw new Error('This view does not belong to the requested Space.');
    const outgoing = current.spaces.find(space => space.id === current.activeSpaceId);
    const switching = current.activeSpaceId !== id;
    if (switching && outgoing && document.activeElement instanceof HTMLElement
      && document.activeElement.closest('[data-space-dock]')?.getAttribute('data-space-dock') === outgoing.id) {
      session.focus.set(outgoing.id, document.activeElement);
    }
    session.focusIntent = switching && presentation?.restoreFocus ? { spaceId: id, sequence } : null;
    // A cached connected flag does not mean the activation IPC has finished.
    // Keep automatic/warm switches visible too, without making progress modal.
    // A caller that shows the connection itself (Add Space) still owns this
    // attempt, so the page's machine notice never shows a second copy of it.
    const shown = presentation?.showConnectionDialog !== false;
    session.attempt = target.kind === 'ssh' ? { spaceId: id, sequence } : null;
    setConnection(target.kind === 'ssh' ? { owner: session, sequence, target, pending: true, error: null, failedDisconnected: false, shown } : null);
    // The initial route can resolve before the first Space snapshot. Its first
    // outgoing selection still owns that route; workingView rejects foreign chats.
    if (switching && !session.pending && outgoing && (session.owner === null || session.owner === outgoing.id)) {
      session.views.getState().remember(outgoing, router.state.location.href);
    }
    // Navigation does not wait for SSH or an endpoint. Completion never navigates.
    if (switching || destination) {
      session.pending = sequence;
      setNavigation(session);
    }
    try {
      const activation = activateSpace(id, presentation?.forceActivation);
      const move = switching || destination
        ? router.navigate({ href: view?.href ?? session.views.getState().restore(target), replace: destination?.replace }).finally(() => {
          if (session.pending === sequence) {
            session.pending = 0;
            if (currentSession.current === session) setNavigation(null);
          }
        }) : Promise.resolve();
      const [result] = await Promise.all([activation, move]);
      if (isCurrent()) setConnection(attempt => attempt?.owner === session && attempt.sequence === sequence
        ? result?.connected ? null : { ...attempt, pending: false } : attempt);
      return isCurrent() ? result : null;
    } catch (error) {
      if (!isCurrent()) return null;
      setConnection(attempt => attempt?.owner === session && attempt.sequence === sequence
        ? { ...attempt, pending: false, error: error instanceof Error ? error.message : String(error),
          failedDisconnected: !readSnapshot().spaces.find(space => space.id === id)?.connected }
        : target?.kind === 'ssh' && presentation?.showConnectionDialog !== false ? { owner: session, sequence, target,
          pending: false, error: error instanceof Error ? error.message : String(error),
          failedDisconnected: !readSnapshot().spaces.find(space => space.id === id)?.connected, shown: true } : attempt);
      throw error;
    }
  }, [activateSpace, activatingSpaceId, isReady, queryClient, readSnapshot, router, session, user?.id]);

  useLayoutEffect(() => {
    const intent = session.focusIntent;
    if (!intent || !isReady || session.pending || session.sequence !== intent.sequence
      || snapshot.activeSpaceId !== intent.spaceId) return;
    const visible = (node?: HTMLElement | null): node is HTMLElement => !!node?.isConnected
      && !node.closest('[hidden], [inert], [aria-hidden="true"]') && node.getClientRects().length > 0;
    let frame = 0;
    const deadline = performance.now() + 750;
    const restoreFocus = () => {
      if (!session.mounted || currentSession.current !== session || session.focusIntent !== intent
        || session.sequence !== intent.sequence) return;
      const remembered = session.focus.get(intent.spaceId);
      const dock = Array.from(document.querySelectorAll<HTMLElement>('[data-space-dock]'))
        .find(node => node.dataset.spaceDock === intent.spaceId);
      const composer = Array.from(dock?.querySelectorAll<HTMLElement>('[contenteditable="true"], textarea, input') ?? []).find(visible);
      const target = visible(remembered) ? remembered : composer
        ?? document.querySelector<HTMLElement>('aside [role=radio][aria-checked=true]');
      if (visible(target)) { target.focus({ preventScroll: true }); session.focusIntent = null; }
      // A closing Radix menu can temporarily keep the destination aria-hidden.
      // Wait for its focus scope to release; never focus a hidden/inert editor.
      else if (performance.now() < deadline) frame = requestAnimationFrame(restoreFocus);
    };
    restoreFocus();
    return () => cancelAnimationFrame(frame);
  }, [isReady, navigation, session, snapshot.activeSpaceId]);

  useEffect(() => {
    const cancelFocus = () => { session.focusIntent = null; };
    window.addEventListener('pointerdown', cancelFocus, true);
    return () => window.removeEventListener('pointerdown', cancelFocus, true);
  }, [session]);

  const latestSelect = useRef(selectSpace);
  latestSelect.current = selectSpace;
  useEffect(() => {
    const followRoute = (location: typeof router.state.location) => {
      if (!isReady || currentSession.current !== session || router.state.location.href !== location.href
        || !queryClient.getQueryData(queryKeys.accountSpaces(user?.id))) return;
      const current = readSnapshot();
      const match = /^\/workspace\/([^/]+)\/chat\//.exec(location.pathname);
      let projectId: string | undefined;
      try { projectId = match ? decodeURIComponent(match[1]) : undefined; } catch { return; }
      const owner = current.spaces.find(space => projectId
        ? space.workspaceIds.includes(projectId) : space.id === current.activeSpaceId);
      if (!owner) return; // Unknown/removed projects never borrow another machine.
      session.owner = owner.id;
      session.views.getState().remember(owner, location.href);
      if (projectId && owner.id !== current.activeSpaceId) {
        void latestSelect.current(owner.id, undefined, { href: location.href, replace: true }).catch(() => undefined);
      }
    };
    if (isReady) followRoute(router.state.location); // Cold native deep link.
    return router.subscribe('onResolved', ({ toLocation }) => followRoute(toLocation));
  }, [isReady, queryClient, readSnapshot, router, session, user?.id]);

  const connectionSpace = connection && snapshot.spaces.find(space => space.id === connection.target.id);
  const visibleConnection = connection && connection.owner === session && session.sequence === connection.sequence
    && snapshot.activeSpaceId === connection.target.id && connectionSpace;
  useLayoutEffect(() => {
    if (connection?.owner === session) session.committedAttempt = Math.max(session.committedAttempt, connection.sequence);
  }, [connection, session]);
  const startingAttempt = session.attempt !== null && session.attempt.sequence === session.sequence
    && session.attempt.sequence > session.committedAttempt && session.attempt.spaceId === snapshot.activeSpaceId;
  const isConnectionPresented = Boolean(visibleConnection) || startingAttempt;
  const value = useMemo(() => ({ viewStore: session.views, mrChatSession: session.mrChats, selectSpace, captureSelection, isNavigating: navigation === session, isConnectionPresented }), [captureSelection, isConnectionPresented, navigation, selectSpace, session]);
  useEffect(() => {
    if (visibleConnection && !connection.pending && connection.failedDisconnected && visibleConnection.connected) {
      setConnection(attempt => attempt === connection ? null : attempt);
    }
  }, [connection, visibleConnection]);
  return <Context.Provider value={value}>{children}
    {visibleConnection && connection.shown && <SpaceConnectionDialog key={`${user?.id}:${connection.sequence}`} space={visibleConnection}
      attempt={connection.sequence} pending={connection.pending} error={connection.error}
      onClose={() => setConnection(attempt => attempt === connection ? null : attempt)}
      onForceRestart={async request => {
        const ownsAttempt = () => session.mounted && currentSession.current === session && session.sequence === connection.sequence;
        if (!ownsAttempt()) return;
        setConnection(attempt => attempt === connection ? { ...attempt, pending: true, error: null } : attempt);
        try {
          await forceRestartSpace(request);
          if (ownsAttempt()) setConnection(attempt => attempt?.sequence === connection.sequence ? null : attempt);
        } catch (error) {
          if (ownsAttempt()) setConnection(attempt => attempt?.sequence === connection.sequence
            ? { ...attempt, pending: false, error: error instanceof Error ? error.message : String(error), failedDisconnected: true } : attempt);
        }
      }}
      onRetry={() => { void selectSpace(visibleConnection.id, undefined, undefined, { forceActivation: true }).catch(() => undefined); }} />}
  </Context.Provider>;
}

/** Auxiliary windows read Spaces without owning the main window's navigation. */
export function useOptionalSpaceNavigation(): SpaceNavigation | null {
  return useContext(Context);
}

export function useSpaceNavigation(): SpaceNavigation {
  const context = useOptionalSpaceNavigation();
  if (!context) throw new Error('useSpaceNavigation must be used inside SpaceNavigationProvider.');
  return context;
}
