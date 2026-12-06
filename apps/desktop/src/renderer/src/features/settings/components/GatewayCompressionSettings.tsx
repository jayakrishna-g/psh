import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useTranslation } from 'react-i18next';
import { runtimeJson } from 'cairnly-runtime-bindings/api';
import { cn } from '@/lib/utils';
import { Button } from '@/ui/button';
import { SettingsRow } from './settings-layout';
import { Skeleton } from '@/ui/skeleton';
import { Switch } from '@/ui/switch';

// request_delta is missing on Runtimes from before the delta switch.
type GatewaySettings = { request_compression: boolean; request_delta?: boolean };
type GatewaySettingsUpdate = { request_compression?: boolean; request_delta?: boolean };
type Switchable = 'request_compression' | 'request_delta';
const path = '/api/gateway/settings';

/** The Runtime's switches for how large Cairnly gateway model requests are uploaded. */
export function GatewayCompressionSettings({ runtimeUrl, unavailableMessage }: {
  runtimeUrl: string | null;
  unavailableMessage: string;
}) {
  const { t } = useTranslation('settings');
  const client = useQueryClient();
  const queryKey = ['gateway-settings', runtimeUrl];
  const query = useQuery({
    queryKey,
    queryFn: () => runtimeJson<GatewaySettings>(runtimeUrl!, path),
    enabled: runtimeUrl !== null,
    refetchOnWindowFocus: true,
  });
  const mutation = useMutation({
    mutationFn: (change: GatewaySettingsUpdate) => runtimeJson<GatewaySettings>(runtimeUrl!, path, {
      method: 'PUT', body: change,
    }),
    onSuccess: (data) => client.setQueryData(queryKey, data),
  });
  const row = (key: Switchable, id: string, label: string, description: string) => (
    <SettingsRow
      searchId={id}
      title={<label htmlFor={id}>{label}</label>}
      description={<span id={`${id}-description`}>{description}</span>}
      control={query.data ? (
        <Switch
          id={id}
          aria-describedby={`${id}-description`}
          checked={query.data[key] === true}
          disabled={mutation.isPending}
          onCheckedChange={(enabled) => mutation.mutate({ [key]: enabled })}
        />
      ) : (
        // No switch until the Runtime answers, so a saved "off" never flashes on.
        <Skeleton aria-hidden className={cn('h-5 w-9 shrink-0 rounded-full', !query.isFetching && 'animate-none')} />
      )}
    />
  );
  return (
    <>
      {row('request_compression', 'gateway-request-compression', t('request_compression'), t('request_compression_desc'))}
      {/* An older Runtime has no delta switch to show. */}
      {(!query.data || typeof query.data.request_delta === 'boolean')
        && row('request_delta', 'gateway-request-delta', t('request_delta'), t('request_delta_desc'))}
      {runtimeUrl === null && (
        <p className="px-3 py-3 text-xs text-muted-foreground sm:px-4">{unavailableMessage}</p>
      )}
      {(query.isError || mutation.isError) && (
        <div role="alert" className="flex items-center gap-2 px-3 py-3 text-xs text-destructive sm:px-4">
          {t('request_compression_error')}
          {query.isError && <Button variant="ghost" size="xs" onClick={() => void query.refetch()}>{t('request_compression_reload')}</Button>}
        </div>
      )}
    </>
  );
}
