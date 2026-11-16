import { useLayoutEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import type { ForceRestartSpaceRequest, SpaceSummary } from '@shared/space-types';
import { getHostStateSnapshot, useUser } from '@/providers/host-state-provider';
import { useActiveSpace } from '@/providers/space-provider';
import { Button } from '@/ui/button';
import { useConfirmDialog } from '@/ui/confirm-dialog';
import { useOptionalSpaceNavigation } from '../SpaceNavigationProvider';
import { settle } from '@/lib/settle';

/** Confirmation never contains a PID; main owns the verified failed process. */
export function ForceRestartSpaceButton({ space, pending, onRestart, size = 'default' }: {
  space: SpaceSummary; pending: boolean; size?: 'default' | 'sm';
  onRestart: (request: ForceRestartSpaceRequest) => Promise<void>;
}) {
  const { t } = useTranslation('sidebar');
  const user = useUser();
  const accountId = user?.id;
  const { activeSpace } = useActiveSpace();
  // Force stop is confirmed against the main window's Space selection, so only
  // it offers one; the Pet and other auxiliary windows keep Retry.
  const navigation = useOptionalSpaceNavigation();
  const { confirm, confirmDialog } = useConfirmDialog();
  const [confirming, setConfirming] = useState(false);
  const inFlight = useRef(false);
  const current = useRef({ space, pending, accountId: user?.id, activeSpaceId: activeSpace.id });
  useLayoutEffect(() => {
    current.current = { space, pending, accountId: user?.id, activeSpaceId: activeSpace.id };
  });
  const available = Boolean(navigation) && space.kind === 'ssh' && !space.connected && space.status === 'runtime_failed'
    && space.failure?.code === 'runtime_stop_failed' && space.failure.canForceStop && space.failure.forceStopId && accountId && activeSpace.id === space.id;
  const restart = async () => {
    if (!navigation || !available || !accountId || !space.failure?.forceStopId || pending || inFlight.current) return;
    inFlight.current = true;
    setConfirming(true);
    const request: ForceRestartSpaceRequest = { spaceId: space.id, accountId, generation: space.generation, forceStopId: space.failure.forceStopId };
    const ownsSelection = navigation.captureSelection();
    // The connection dialog/notice owns the failure, rather than a second toast.
    await settle(async () => {
      const confirmed = await confirm({
        title: t('space_force_stop_title', { name: space.name }),
        description: t('space_force_stop_warning'),
        confirmLabel: t('space_force_stop_confirm'), variant: 'destructive',
      });
      const latest = current.current;
      if (!confirmed || !ownsSelection() || getHostStateSnapshot().user?.id !== request.accountId
        || latest.activeSpaceId !== request.spaceId || latest.space.id !== request.spaceId
        || latest.space.generation !== request.generation || latest.space.connected || latest.pending
        || latest.space.failure?.code !== 'runtime_stop_failed' || !latest.space.failure.canForceStop
        || latest.space.failure.forceStopId !== request.forceStopId) return;
      await onRestart(request);
    });
    inFlight.current = false;
    setConfirming(false);
  };
  if (!available) return null;
  return <>
    <Button variant="outline" size={size} disabled={pending || confirming} onClick={() => void restart()}>{t('space_force_stop_retry')}</Button>
    {confirmDialog}
  </>;
}
