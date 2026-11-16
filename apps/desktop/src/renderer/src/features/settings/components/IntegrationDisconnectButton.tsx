import { useEffect, useState } from 'react';
import { useIsMutating, useMutation, useQueryClient, type QueryKey } from '@tanstack/react-query';
import { useTranslation } from 'react-i18next';
import { useActiveSpace } from '@/providers/space-provider';
import { useUser } from '@/providers/host-state-provider';
import { useSpaceActionOwner } from '@/features/spaces/use-space-action-owner';
import { deleteGitlabToken, deleteHarnessToken } from '@/features/mr-hub/api';
import { Alert, AlertDescription } from '@/ui/alert';
import { Button } from '@/ui/button';
import { ConfirmDialog } from '@/ui/confirm-dialog';
import { resetSpaceIntegrationCache } from '@/lib/space-integration-cache';

type Props = {
  service: 'gitlab' | 'harness';
  statusQueryKey: QueryKey;
  disabled: boolean;
  onDisconnected: () => void;
};

/** Credential removal has the same machine/account lifetime and lock as saving. */
export function IntegrationDisconnectButton(props: Props) {
  const { activeSpace: space } = useActiveSpace();
  const accountId = useUser()?.id;
  const owner = useSpaceActionOwner(['integration-disconnect', props.service]);
  if (!accountId) return null;
  return <OwnedDisconnectButton key={`${owner.key}:${owner.enabled}`} {...props}
    owner={owner} accountId={accountId} spaceId={space.id} spaceName={space.name} />;
}

function OwnedDisconnectButton({ service, statusQueryKey, disabled, onDisconnected, owner, accountId, spaceId, spaceName }: Props & {
  owner: ReturnType<typeof useSpaceActionOwner>;
  accountId: string;
  spaceId: string;
  spaceName: string;
}) {
  const { t } = useTranslation('settings');
  const queryClient = useQueryClient();
  type Lease = NonNullable<ReturnType<typeof owner.tryCapture>>;
  const [confirmation, setConfirmation] = useState<Lease | null>(null);
  const [error, setError] = useState<string | null>(null);
  const mutationKey = ['space-settings-save', accountId, spaceId, service] as const;
  const pending = useIsMutating({ mutationKey, exact: true }) > 0;
  const label = service === 'gitlab' ? 'GitLab' : 'Harness';
  useEffect(() => {
    if (disabled || pending) setConfirmation(null);
  }, [disabled, pending]);
  const canRemove = () => {
    const status = queryClient.getQueryState<{ connected: boolean }>(statusQueryKey);
    return !disabled && status?.status === 'success' && status.data?.connected
      && status.fetchStatus === 'idle' && !status.isInvalidated
      && queryClient.isMutating({ mutationKey, exact: true }) === 0;
  };
  const removal = useMutation({
    mutationKey,
    gcTime: 0,
    mutationFn: ({ lease }: { lease: Lease }) => {
      if (!lease.isCurrent()) throw new Error('The integration settings target changed.');
      return (service === 'gitlab' ? deleteGitlabToken : deleteHarnessToken)(lease.owner.runtimeUrl);
    },
    onSuccess: (_saved, { lease }) => {
      void resetSpaceIntegrationCache(queryClient, { accountId, spaceId, service });
      if (lease.isCurrent()) {
        setError(null);
        onDisconnected();
      }
    },
    onError: (cause, { lease }) => {
      if (lease.isCurrent()) setError(cause instanceof Error ? cause.message : String(cause));
    },
  });
  return <div className="flex flex-col items-start gap-2">
    <Button variant="outline" size="sm" disabled={disabled || pending || !owner.enabled}
      aria-label={t('integration_disconnect_label', { service: label })}
      onClick={() => {
        if (!canRemove()) return;
        const lease = owner.tryCapture();
        if (lease) setConfirmation(lease);
      }}>
      {t('integration_disconnect_label', { service: label })}
    </Button>
    {error && <Alert variant="destructive"><AlertDescription>{error}</AlertDescription></Alert>}
    <ConfirmDialog open={Boolean(confirmation) && !disabled && !pending}
      title={t('integration_disconnect_title', { service: label, name: spaceName })}
      description={t('integration_disconnect_description', { service: label, name: spaceName })}
      confirmLabel={t('integration_disconnect_confirm')} variant="destructive"
      onOpenChange={open => { if (!open) setConfirmation(null); }}
      onConfirm={() => {
        const lease = confirmation;
        setConfirmation(null);
        if (!lease?.isCurrent() || !canRemove()) return;
        removal.mutate({ lease });
      }} />
  </div>;
}
