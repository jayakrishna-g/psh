import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useTranslation } from 'react-i18next';
import { runtimeJson } from 'cairnly-runtime-bindings/api';
import { formatTokenCount } from '@/lib/format-tokens';
import { Button } from '@/ui/button';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/ui/select';
import { SettingResetButton, SettingsRow, SettingsSection } from './settings-layout';
import {
  CONTEXT_COMPACTION_PATH,
  DEFAULT_CONTEXT_COMPACTION,
  percentChoices,
  tokenChoices,
  type ContextCompactionPreferences,
} from '../lib/context-compaction';

type Translate = (key: string, options?: Record<string, unknown>) => string;

const NO_TOKEN_THRESHOLD = 'none';

export function ContextCompactionSettings({ runtimeUrl }: { runtimeUrl: string }) {
  const { t } = useTranslation('settings');
  const client = useQueryClient();
  const key = ['context-compaction-preferences', runtimeUrl];
  const query = useQuery({
    queryKey: key,
    queryFn: () => runtimeJson<ContextCompactionPreferences>(runtimeUrl, CONTEXT_COMPACTION_PATH),
  });
  const save = useMutation({
    mutationFn: (preferences: ContextCompactionPreferences) =>
      runtimeJson<ContextCompactionPreferences>(runtimeUrl, CONTEXT_COMPACTION_PATH, {
        method: 'PUT',
        body: preferences,
      }),
    onSuccess: (data) => client.setQueryData(key, data),
  });
  return (
    <ContextCompactionView
      t={t}
      preferences={query.data}
      disabled={!query.data || query.isError || save.isPending}
      failed={query.isError || save.isError}
      onChange={(change) => query.data && save.mutate({ ...query.data, ...change })}
      onReload={query.isError ? () => void query.refetch() : undefined}
    />
  );
}

/** The section itself, from values rather than queries. */
export function ContextCompactionView({
  t,
  preferences,
  disabled,
  failed,
  onChange,
  onReload,
}: {
  t: Translate;
  preferences: ContextCompactionPreferences | undefined;
  disabled: boolean;
  failed: boolean;
  onChange: (change: Partial<ContextCompactionPreferences>) => void;
  onReload?: () => void;
}) {
  const percent = preferences?.threshold_percent ?? DEFAULT_CONTEXT_COMPACTION.threshold_percent;
  const tokens = preferences ? preferences.threshold_tokens : DEFAULT_CONTEXT_COMPACTION.threshold_tokens;
  const percentLabel = t('context_compaction_percent');
  const tokensLabel = t('context_compaction_tokens');
  return (
    <SettingsSection title={t('context_compaction')}>
      <SettingsRow
        searchId="context-compaction-percent"
        title={<label htmlFor="context-compaction-percent">{percentLabel}</label>}
        description={t('context_compaction_percent_desc')}
        resetAction={preferences && percent !== DEFAULT_CONTEXT_COMPACTION.threshold_percent ? (
          <SettingResetButton
            label={percentLabel}
            onClick={() => onChange({ threshold_percent: DEFAULT_CONTEXT_COMPACTION.threshold_percent })}
          />
        ) : null}
        control={(
          <Select
            value={String(percent)}
            disabled={disabled}
            onValueChange={(value) => onChange({ threshold_percent: Number(value) })}
          >
            <SelectTrigger id="context-compaction-percent" className="h-8 w-full text-sm sm:w-44">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {percentChoices(percent).map((choice) => (
                <SelectItem key={choice} value={String(choice)}>
                  {t('context_compaction_percent_value', { percent: choice })}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        )}
      />
      <SettingsRow
        searchId="context-compaction-tokens"
        title={<label htmlFor="context-compaction-tokens">{tokensLabel}</label>}
        description={t('context_compaction_tokens_desc')}
        resetAction={preferences && tokens !== DEFAULT_CONTEXT_COMPACTION.threshold_tokens ? (
          <SettingResetButton
            label={tokensLabel}
            onClick={() => onChange({ threshold_tokens: DEFAULT_CONTEXT_COMPACTION.threshold_tokens })}
          />
        ) : null}
        control={(
          <Select
            value={tokens == null ? NO_TOKEN_THRESHOLD : String(tokens)}
            disabled={disabled}
            onValueChange={(value) =>
              onChange({ threshold_tokens: value === NO_TOKEN_THRESHOLD ? null : Number(value) })
            }
          >
            <SelectTrigger id="context-compaction-tokens" className="h-8 w-full text-sm sm:w-44">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value={NO_TOKEN_THRESHOLD}>{t('context_compaction_tokens_none')}</SelectItem>
              {tokenChoices(tokens).map((choice) => (
                <SelectItem key={choice} value={String(choice)}>
                  {t('context_compaction_tokens_value', { tokens: formatTokenCount(choice) })}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        )}
      />
      {failed && (
        <div role="alert" className="flex items-center gap-2 px-3 py-3 text-xs text-destructive sm:px-4">
          {t('context_compaction_save_error')}
          {onReload && (
            <Button variant="ghost" size="xs" onClick={onReload}>
              {t('automatic_model_fallback_reload')}
            </Button>
          )}
        </div>
      )}
    </SettingsSection>
  );
}
