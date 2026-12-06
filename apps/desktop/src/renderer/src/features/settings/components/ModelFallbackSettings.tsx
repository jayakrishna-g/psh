import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useTranslation } from 'react-i18next';
import { runtimeJson } from 'cairnly-runtime-bindings/api';
import { SettingsRow, SettingsSection } from './settings-layout';
import { Switch } from '@/ui/switch';
import { Button } from '@/ui/button';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/ui/select';
import { useStoreLlms } from '@/features/chat/hooks/use-llm-registry';

import { fallbackModelOptions } from '../lib/fallback-models';

type RecoverySettings = { automatic_model_fallback: boolean; fallback_models: string[] };
const path = '/api/model-recovery/settings';

export function ModelFallbackSettings({ runtimeUrl }: { runtimeUrl: string }) {
  const { t } = useTranslation('settings');
  const client = useQueryClient();
  const regular = useStoreLlms(runtimeUrl);
  const incognito = useStoreLlms(runtimeUrl, true);
  const models = fallbackModelOptions(regular.llms, incognito.llms);
  const queryKey = ['model-recovery-settings', runtimeUrl];
  const query = useQuery({
    queryKey,
    queryFn: () => runtimeJson<RecoverySettings>(runtimeUrl, path),
    refetchOnWindowFocus: true,
  });
  const mutation = useMutation({
    mutationFn: (settings: Partial<RecoverySettings>) => runtimeJson<RecoverySettings>(runtimeUrl, path, {
      method: 'PUT', body: settings,
    }),
    onSuccess: (data) => client.setQueryData(queryKey, data),
  });
  return (
    <SettingsSection title={t('automatic_model_fallback')}>
      <SettingsRow
        searchId="automatic-model-fallback"
        title={<label htmlFor="automatic-model-fallback">{t('automatic_model_fallback')}</label>}
        description={<span id="automatic-model-fallback-description">{t('automatic_model_fallback_desc')}</span>}
        control={(
          <Switch
            id="automatic-model-fallback"
            aria-describedby="automatic-model-fallback-description"
            checked={query.data?.automatic_model_fallback ?? true}
            disabled={!query.data || query.isError || mutation.isPending}
            onCheckedChange={(enabled) => mutation.mutate({ automatic_model_fallback: enabled })}
          />
        )}
      />
      {([0, 1] as const).map((index) => {
        const selected: string | undefined = query.data?.fallback_models[index];
        // The second slot follows the first: there is no second fallback without a first.
        const needsFirst = index === 1 && !query.data?.fallback_models[0];
        return (
          <SettingsRow
            key={index}
            searchId={index === 0 ? 'fallback-model-first' : 'fallback-model-second'}
            title={(
              <label htmlFor={`fallback-model-${index}`}>
                {t(index === 0 ? 'fallback_model_first' : 'fallback_model_second')}
              </label>
            )}
            description={index === 0 ? t('fallback_models_order_desc') : undefined}
            control={(
              <Select value={selected}
                disabled={!query.data || query.isError || mutation.isPending || !regular.canUseLlms || !incognito.canUseLlms || models.length === 0 || needsFirst}
                onValueChange={(value) => {
                  if (!query.data || !regular.canUseLlms || !incognito.canUseLlms) return;
                  const next = [...query.data.fallback_models];
                  next[index] = value;
                  mutation.mutate({ fallback_models: next.slice(0, 2) });
                }}>
                <SelectTrigger id={`fallback-model-${index}`} className="h-8 w-full text-sm sm:w-56"><SelectValue /></SelectTrigger>
                <SelectContent>
                  {selected && !models.some((model) => model.llm_id === selected) && (
                    <SelectItem value={selected} disabled>{selected} — {t('fallback_model_unavailable')}</SelectItem>
                  )}
                  {models.map((model) => (
                    <SelectItem key={model.llm_id} value={model.llm_id}>
                      {model.display_name || model.llm_id}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            )}
          />
        );
      })}
      {(query.isError || mutation.isError) && (
        <div role="alert" className="flex items-center gap-2 px-3 py-3 text-xs text-destructive sm:px-4">
          {t('automatic_model_fallback_error')}
          {query.isError && <Button variant="ghost" size="xs" onClick={() => void query.refetch()}>{t('automatic_model_fallback_reload')}</Button>}
        </div>
      )}
    </SettingsSection>
  );
}
