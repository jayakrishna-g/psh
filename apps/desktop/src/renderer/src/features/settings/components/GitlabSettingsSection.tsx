import { useEffect, useRef, useState } from 'react';
import { useIsMutating, useMutation, useQueryClient } from '@tanstack/react-query';
import { useTranslation } from 'react-i18next';
import { CircleAlertIcon, LoaderIcon, SaveIcon } from 'lucide-react';
import { toast } from 'sonner';
import { cn } from '@/lib/utils';
import { useActiveSpace } from '@/providers/space-provider';
import { useUser } from '@/providers/host-state-provider';
import { useSpaceActionOwner } from '@/features/spaces/use-space-action-owner';
import { spaceCachedQueryOptions } from '@/lib/space-query-cache';
import { resetSpaceIntegrationCache } from '@/lib/space-integration-cache';
import { useSpaceCachedQuery } from '@/lib/use-space-cached-query';
import type { SpaceSummary } from '@shared/space-types';

import {
  fetchGitlabStatus,
  saveGitlabToken,
  updateGitlabUrl,
} from '@/features/mr-hub/api';
import { Alert, AlertDescription, AlertTitle } from '@/ui/alert';
import { Badge } from '@/ui/badge';
import { Button } from '@/ui/button';
import { Input } from '@/ui/input';
import { Skeleton } from '@/ui/skeleton';
import { IntegrationDisconnectButton } from './IntegrationDisconnectButton';
import { SettingsRow, SettingsSection } from './settings-layout';

type GitlabSettingsSectionProps = {
  runtimeUrl: string | null;
};

export function GitlabSettingsSection({
  runtimeUrl,
}: GitlabSettingsSectionProps) {
  const { activeSpace: space } = useActiveSpace();
  const accountId = useUser()?.id;
  const owner = useSpaceActionOwner(['gitlab-settings-form'], space.runtimeUrl === runtimeUrl);
  if (!accountId) return null;
  // Retain only server-provided, non-secret presentation. Token drafts and
  // transient save feedback cannot cross machine/account/connection lifetimes.
  return <SpaceGitlabSettingsForm key={`${owner.key}:${owner.enabled}`}
    runtimeUrl={runtimeUrl} space={space} accountId={accountId} connected={owner.enabled} />;
}

function SpaceGitlabSettingsForm({ runtimeUrl, space, accountId, connected }: GitlabSettingsSectionProps & {
  space: SpaceSummary;
  accountId: string;
  connected: boolean;
}) {
  const { t } = useTranslation('settings');
  const queryClient = useQueryClient();
  const [draftUrl, setDraftUrl] = useState<string | null>(null);
  const [apiKey, setApiKey] = useState('');
  const secretForRequest = useRef<string | null>(null);
  useEffect(() => () => { secretForRequest.current = null; }, []);
  const options = spaceCachedQueryOptions({
    queryClient,
    scope: { accountId, spaceId: space.id, resource: ['mr-hub', 'gitlab-status'] },
    generation: space.generation,
    queryKey: ['mr-hub', 'gitlab-status', runtimeUrl],
    queryFn: () => fetchGitlabStatus(runtimeUrl!),
    enabled: connected,
  });
  const statusQuery = useSpaceCachedQuery({
    ...options,
    staleTime: 30_000,
    refetchOnMount: 'always',
    retry: false,
  });
  const status = statusQuery.presentationData;
  const readOnly = !connected || !statusQuery.isSuccess || statusQuery.isCachedData || statusQuery.isFetching;
  // A verified read admits a save below. Once admitted, its lifetime belongs
  // to the connection, not to a background status refresh that starts later.
  const { tryCapture } = useSpaceActionOwner(['gitlab-settings-save'], connected);
  const mutationKey = ['space-settings-save', accountId, space.id, 'gitlab'] as const;
  const isPending = useIsMutating({ mutationKey, exact: true }) > 0;
  const saveMutation = useMutation({
    mutationKey,
    gcTime: 0,
    mutationFn: async ({ gitlabUrl, lease }: { gitlabUrl: string; withToken: boolean; lease: NonNullable<ReturnType<typeof tryCapture>> }) => {
      // The credential is transient request data, not mutation-cache variables.
      const token = secretForRequest.current;
      secretForRequest.current = null;
      await queryClient.cancelQueries({ queryKey: options.queryKey, exact: true });
      if (!lease.isCurrent()) throw new Error('The GitLab settings target changed.');
      return token ? saveGitlabToken(lease.owner.runtimeUrl, token, gitlabUrl)
        : updateGitlabUrl(lease.owner.runtimeUrl, gitlabUrl);
    },
    onSuccess: (saved, { lease, withToken }) => {
      const current = lease.isCurrent();
      void resetSpaceIntegrationCache(queryClient, { accountId, spaceId: space.id, service: 'gitlab' },
        current ? { queryKey: options.queryKey, data: saved } : undefined);
      if (!current) return;
      setDraftUrl(null);
      setApiKey('');
      toast.success(t(withToken ? 'gitlab_api_key_saved' : 'gitlab_instance_saved'));
    },
  });

  const currentUrl = status?.gitlab_url ?? '';
  const displayedUrl = draftUrl ?? currentUrl;
  const isDirty = displayedUrl.trim() !== currentUrl;
  const isValid = Boolean(displayedUrl.trim());
  const hasApiKey = Boolean(apiKey.trim());
  const canSave = isValid
    && !readOnly
    && !isPending
    && (hasApiKey || (Boolean(status?.connected) && isDirty));

  const saveSettings = () => {
    if (!canSave || queryClient.isMutating({ mutationKey, exact: true }) > 0) return;
    const verified = queryClient.getQueryState(options.queryKey);
    if (verified?.status !== 'success' || verified.fetchStatus !== 'idle' || verified.isInvalidated) return;
    const lease = tryCapture();
    if (!lease) return;
    secretForRequest.current = apiKey.trim() || null;
    saveMutation.mutate({ gitlabUrl: displayedUrl.trim(), withToken: hasApiKey, lease });
  };
  const cacheMessage = !connected
    ? t(status ? 'gitlab_cache_saved' : 'gitlab_connect_to_load', { name: space.name })
    : statusQuery.isError && status ? t('gitlab_cache_failed', { name: space.name })
      : status && readOnly ? t('gitlab_cache_refreshing', { name: space.name }) : null;
  const retryStatus = connected && statusQuery.isError ? (
    <Button variant="outline" size="sm" aria-label={t('gitlab_retry_label')}
      disabled={statusQuery.isFetching || isPending}
      onClick={() => {
        if (!tryCapture() || queryClient.getQueryState(options.queryKey)?.fetchStatus !== 'idle'
          || queryClient.isMutating({ mutationKey, exact: true }) > 0) return;
        void statusQuery.refetch();
      }}>
      {statusQuery.isFetching && <LoaderIcon size="1em" data-icon="inline-start" className="animate-spin" />}
      {t('common:retry')}
    </Button>
  ) : null;

  const pad = 'px-3 py-3 sm:px-4';
  return (
    <SettingsSection
      title={t('gitlab_integration')}
      description={t('mr_hub_settings_desc')}
      headerAction={status ? (
        <Badge variant="outline">
          {readOnly ? t('gitlab_cached_status', { status: t(status.connected ? 'gitlab_connected' : 'gitlab_not_connected') })
            : t(status.connected ? 'gitlab_connected' : 'gitlab_not_connected')}
        </Badge>
      ) : null}
    >
      {cacheMessage && (
        <div className={pad}>
          <Alert role="status">
            <AlertDescription className="flex flex-wrap items-center justify-between gap-3">
              <span>{cacheMessage}</span>
              {retryStatus}
            </AlertDescription>
          </Alert>
        </div>
      )}
      {statusQuery.isPending && !status && connected ? (
        <div className={cn(pad, 'flex flex-col gap-3')}>
          <Skeleton className="h-5 w-24" />
          <Skeleton className="h-9 w-full" />
        </div>
      ) : statusQuery.isError && !status ? (
        <div className={pad}>
          <Alert variant="destructive">
            <CircleAlertIcon size="1em" />
            <AlertTitle>{t('gitlab_instance_load_failed')}</AlertTitle>
            <AlertDescription className="flex flex-wrap items-center justify-between gap-3">
              <span>{statusQuery.error.message}</span>
              {retryStatus}
            </AlertDescription>
          </Alert>
        </div>
      ) : status ? (
        <>
          <SettingsRow
            searchId="gitlab-instance-url"
            title={<label htmlFor="settings-gitlab-instance-url">{t('gitlab_instance_url')}</label>}
            description={status.connected
              ? t('gitlab_instance_url_connected_desc')
              : t('gitlab_instance_url_desc')}
            control={(
              <Input
                id="settings-gitlab-instance-url"
                type="url"
                value={displayedUrl}
                onChange={(event) => setDraftUrl(event.target.value)}
                placeholder="https://gitlab.example.com"
                autoComplete="url"
                spellCheck={false}
                aria-invalid={!isValid}
                readOnly={readOnly || isPending}
                className="h-8 w-full text-sm sm:w-72"
              />
            )}
          />
          <SettingsRow
            searchId="gitlab-api-key"
            title={<label htmlFor="settings-gitlab-api-key">{t('gitlab_api_key')}</label>}
            description={t('gitlab_api_key_desc', { name: space.name })}
            control={(
              <Input
                id="settings-gitlab-api-key"
                type="password"
                value={apiKey}
                onChange={(event) => setApiKey(event.target.value)}
                placeholder="glpat-xxxxxxxxxxxxxxxxxxxx"
                autoComplete="new-password"
                spellCheck={false}
                className="h-8 w-full font-mono text-xs sm:w-72"
                disabled={readOnly || isPending}
              />
            )}
          />
          <div className={cn(pad, 'flex flex-col gap-3')}>
            {saveMutation.isError ? (
              <Alert variant="destructive">
                <CircleAlertIcon size="1em" />
                <AlertTitle>{t('gitlab_instance_save_failed')}</AlertTitle>
                <AlertDescription>
                  {saveMutation.error.message}
                </AlertDescription>
              </Alert>
            ) : null}
            <div className="flex flex-wrap items-center justify-end gap-2">
              {status.connected && <IntegrationDisconnectButton service="gitlab"
                statusQueryKey={options.queryKey} disabled={readOnly}
                onDisconnected={() => { setApiKey(''); setDraftUrl(null); }} />}
              <Button
                type="button"
                size="sm"
                onClick={saveSettings}
                disabled={!canSave}
              >
                {isPending ? (
                  <LoaderIcon size="1em" data-icon="inline-start" className="animate-spin" />
                ) : (
                  <SaveIcon size="1em" data-icon="inline-start" />
                )}
                {isPending
                  ? t('gitlab_instance_saving')
                  : hasApiKey
                    ? status.connected
                      ? t('gitlab_api_key_update')
                      : t('gitlab_api_key_connect')
                    : t('gitlab_instance_save')}
              </Button>
            </div>
          </div>
        </>
      ) : null}
    </SettingsSection>
  );
}
