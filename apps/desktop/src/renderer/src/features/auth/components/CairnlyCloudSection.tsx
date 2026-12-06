import { useCallback, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { CloudIcon, LoaderIcon, LogInIcon, LogOut } from 'lucide-react';
import { Button } from '@/ui/button';
import { useConfirmDialog } from '@/ui/confirm-dialog';
import { SettingsRow, SettingsSection } from '@/features/settings/components/settings-layout';
import { isAuthFlowActive } from '@/features/auth/login-state';
import { postMessage, useAuthFlow, useRuntimeUrl } from '@/providers/host-state-provider';
import { connectCairnlyCloud, useCloudAccount, useCloudAvailable } from '@/providers/cloud-account';

type CloudAccountLike = {
  username?: string | null;
  name?: string | null;
  display_name?: string | null;
  email?: string | null;
};

function cloudAccountName(account: CloudAccountLike): string {
  return account.display_name || account.name || account.email || account.username || 'Cairnly Cloud';
}

function ConnectButton({ size = 'sm' }: { size?: 'sm' | 'default' }) {
  const { t } = useTranslation('profile');
  const authFlow = useAuthFlow();
  const runtimeUrl = useRuntimeUrl();
  const busy = isAuthFlowActive(authFlow.status);
  return (
    <Button
      type="button"
      size={size}
      onClick={connectCairnlyCloud}
      disabled={busy || !runtimeUrl}
    >
      {busy
        ? <LoaderIcon data-icon="inline-start" aria-hidden className="animate-spin" />
        : <LogInIcon data-icon="inline-start" aria-hidden />}
      {busy ? t('cairnly_cloud_connecting') : t('cairnly_cloud_connect')}
    </Button>
  );
}

/**
 * Settings → Account → Cairnly Cloud. Connecting is optional and only affects
 * cloud features; disconnecting never signs the user out of the app. Hidden
 * when this build has no Cairnly Cloud sign-in configured.
 */
export function CairnlyCloudSettingsSection() {
  const { t } = useTranslation('profile');
  const cloudAvailable = useCloudAvailable();
  const cloudAccount = useCloudAccount();
  const { confirm, confirmDialog } = useConfirmDialog();

  const handleDisconnect = useCallback(async () => {
    const confirmed = await confirm({
      title: t('cairnly_cloud_disconnect_confirm_title'),
      description: t('cairnly_cloud_disconnect_confirm_body'),
      confirmLabel: t('cairnly_cloud_disconnect'),
      variant: 'destructive',
    });
    // Main clears the cloud tokens and web-client cookie; the local user,
    // projects and SSH connections stay as they are.
    if (confirmed) postMessage({ type: 'logout' });
  }, [confirm, t]);

  if (!cloudAvailable && !cloudAccount) return null;

  return (
    <>
      <SettingsSection
        searchId="account-cairnly-cloud"
        title={t('cairnly_cloud_title')}
        description={t('cairnly_cloud_desc')}
      >
        <SettingsRow
          title={cloudAccount
            ? t('cairnly_cloud_connected_as', { name: cloudAccountName(cloudAccount) })
            : t('cairnly_cloud_not_connected')}
          description={cloudAccount?.email ?? undefined}
          control={cloudAccount ? (
            <Button
              type="button"
              variant="outline"
              size="sm"
              className="text-muted-foreground hover:text-foreground"
              onClick={() => void handleDisconnect()}
            >
              <LogOut data-icon="inline-start" aria-hidden />
              {t('cairnly_cloud_disconnect')}
            </Button>
          ) : <ConnectButton />}
        />
      </SettingsSection>
      {confirmDialog}
    </>
  );
}

/**
 * Entry gate for a cloud-only feature: renders `children` while Cairnly Cloud is
 * connected and a "Connect to Cairnly Cloud" prompt otherwise (or a short note
 * when this build cannot connect at all).
 */
export function CairnlyCloudGate({ children, className }: { children: ReactNode; className?: string }) {
  const cloudAccount = useCloudAccount();
  if (cloudAccount) return <>{children}</>;
  return <ConnectCairnlyCloudPrompt className={className} />;
}

export function ConnectCairnlyCloudPrompt({ className }: { className?: string }) {
  const { t } = useTranslation('profile');
  const cloudAvailable = useCloudAvailable();
  return (
    <div className={className ?? 'flex h-full min-h-48 items-center justify-center p-6'}>
      <div className="flex max-w-sm flex-col items-center gap-3 text-center" role="status">
        <span className="flex size-10 items-center justify-center rounded-full bg-muted text-muted-foreground">
          <CloudIcon className="size-5" aria-hidden />
        </span>
        <div className="text-sm font-medium text-foreground">{t('cairnly_cloud_required_title')}</div>
        <div className="text-sm text-muted-foreground">
          {cloudAvailable ? t('cairnly_cloud_required_desc') : t('cairnly_cloud_unavailable_desc')}
        </div>
        {cloudAvailable && <ConnectButton />}
      </div>
    </div>
  );
}
