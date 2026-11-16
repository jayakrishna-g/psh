/**
 * Restores the last active workspace on mount.
 *
 * Local restore waits for the app runtime. Remote restore is explicitly
 * deferred: Space activation restores the route immediately while connecting
 * that machine. Project focus only follows a verified connection.
 *
 * The hook waits for the saved Space inventory and for {@link useAppLifecycle}
 * to report `phase === 'ready'` before invoking the restore IPC. Otherwise restore can race
 * the runtime bootstrap and end up activating a workspace against a
 * still-installing runtime, which throws confusingly. Gating on the
 * canonical lifecycle ensures restore only fires when the runtime URL is
 * usable (the `(runtimeUrl) ⇔ (phase === 'ready')` invariant from
 * runtime-bindings' `state/protocol.ts`).
 */

import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { useNavigate, useRouter } from '@tanstack/react-router';
import { useQueryClient } from '@tanstack/react-query';
import { getElectronAPI } from '@/lib/rpc';
import { queryKeys } from '@/lib/query-keys';
import { useAppLifecycle, useRuntimeUrl, useUser } from '@/providers/host-state-provider';
import { useSpaceNavigation } from '@/features/spaces/SpaceNavigationProvider';
import { useActiveSpace } from '@/providers/space-provider';
import type { SpacesSnapshot } from '@shared/space-types';

export function useWorkspaceRestore() {
  const navigate = useNavigate();
  const router = useRouter();
  const queryClient = useQueryClient();
  const { captureSelection, selectSpace } = useSpaceNavigation();
  // selectSpace follows pushed inventory snapshots. Use its latest callback
  // without replaying startup on every progress update (an empty Space stays
  // on /workspace, so a route-change guard alone cannot prevent that replay).
  const selectRestoredSpace = useRef(selectSpace);
  selectRestoredSpace.current = selectSpace;
  const { isReady } = useActiveSpace();
  const user = useUser();
  const restore = useMemo(() => ({
    attempted: false,
    request: null as ReturnType<ReturnType<typeof getElectronAPI>['restoreLastActiveWorkspace']> | null,
  }), [user?.id]);
  const lifecycle = useAppLifecycle();
  const runtimeUrl = useRuntimeUrl();
  const scope = useRef({ phase: lifecycle.phase, runtimeUrl, userId: user?.id, generation: 0 });
  // Revoke old async results at commit, before they can beat passive effects.
  useLayoutEffect(() => {
    if (scope.current.phase !== lifecycle.phase || scope.current.runtimeUrl !== runtimeUrl || scope.current.userId !== user?.id) {
      scope.current = { phase: lifecycle.phase, runtimeUrl, userId: user?.id, generation: scope.current.generation + 1 };
    }
  }, [lifecycle.phase, runtimeUrl, user?.id]);
  const [readySession, setReadySession] = useState<typeof restore | null>(null);
  useEffect(() => {
    if (isReady && lifecycle.phase === 'ready') setReadySession(restore);
  }, [isReady, lifecycle.phase, restore]);

  useEffect(() => {
    if (!isReady || restore.attempted) return;
    // Wait until the runtime is actually ready — the canonical lifecycle is
    // the single signal we trust here. Bootstrap / authenticating phases
    // mean `restoreLastActiveWorkspace` would race the runtime startup.
    // Readiness starts this account's restore once. Later runtime restarts must
    // not tear down/replay an already-started startup intent.
    if (readySession !== restore) return;
    restore.attempted = true;
    // A deep link or an already-selected working page takes precedence over
    // startup defaults. Capture location identity, not only its pathname.
    const location = router.state.location;
    if (!['/', '/workspace', '/workspace/'].includes(location.pathname)) return;
    const selectionIsCurrent = captureSelection();
    const generation = scope.current.generation;
    let cancelled = false;
    const isCurrent = () => !cancelled && selectionIsCurrent() && router.state.location === location
      && scope.current.generation === generation;

    const api = getElectronAPI();
    // Strict Mode may replay the effect; share the read rather than issuing a
    // second startup activation. Only the live effect may apply its result.
    restore.request ??= api.restoreLastActiveWorkspace();
    const applyRestore = async () => {
      const result = await restore.request!;
      if (!isCurrent()) return;
      if (result.status === 'restored' || result.status === 'deferred') {
        const snapshot = queryClient.getQueryData<SpacesSnapshot>(queryKeys.accountSpaces(user?.id));
        const owner = snapshot?.spaces.find(space => result.workspaceId
          ? space.workspaceIds.includes(result.workspaceId) : space.id === snapshot.activeSpaceId);
        if (owner?.kind === 'ssh') {
          // This is the one startup connection intent, even for an empty Space.
          // Selection restores the page before SSH completes and retains it on
          // failure. Project focus must never become an implicit retry path.
          await selectRestoredSpace.current(owner.id, undefined, { href: result.workspaceId
            ? `/workspace/${encodeURIComponent(result.workspaceId)}/chat/new` : '/workspace' });
          return;
        }
      }
      if (result.status === 'restored') {
        void queryClient.invalidateQueries({ queryKey: queryKeys.workspaces() });
        void queryClient.invalidateQueries({ queryKey: queryKeys.remoteHosts() });
        void queryClient.invalidateQueries({ queryKey: queryKeys.remoteWorkspaces() });
        if (result.workspaceId) {
          navigate({ to: '/workspace/$workspaceId/chat/new', params: { workspaceId: result.workspaceId } });
        } else {
          navigate({ to: '/workspace' });
        }
        return;
      }
      if (result.status === 'deferred' && result.workspaceId) {
        navigate({
          to: '/workspace/$workspaceId/chat/new',
          params: { workspaceId: result.workspaceId },
        });
        return;
      }
      if (result.status === 'failed') {
        navigate({ to: '/workspace' });
        return;
      }
      // status === 'not_found' — no stored workspace
      const folder = await api.getCurrentFolder();
      if (!isCurrent()) return;
      if (!folder) { void navigate({ to: '/workspace' }); return; }
      const initResult = await api.initWorkspace(folder);
      if (!isCurrent()) return;
      void queryClient.invalidateQueries({ queryKey: queryKeys.workspaces() });
      void navigate({ to: '/workspace/$workspaceId/chat/new', params: { workspaceId: initResult.workspaceId } });
    };
    void applyRestore().catch(() => {
      if (isCurrent()) void navigate({ to: '/workspace' });
    });
    return () => { cancelled = true; restore.attempted = false; };
  }, [captureSelection, queryClient, navigate, readySession, isReady, restore, router, user?.id]);
}
