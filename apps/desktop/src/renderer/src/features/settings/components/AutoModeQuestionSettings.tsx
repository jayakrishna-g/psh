import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useTranslation } from 'react-i18next';
import { runtimeJson } from 'cairnly-runtime-bindings/api';
import { Button } from '@/ui/button';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/ui/select';
import { SettingsRow, SettingsSection } from './settings-layout';
import { Switch } from '@/ui/switch';

type Preferences = {
  question_timeout_enabled: boolean;
  question_timeout_seconds: number;
};

const path = '/api/preferences/auto-mode';

export function AutoModeQuestionSettings({ runtimeUrl }: { runtimeUrl: string }) {
  const { t } = useTranslation(['settings', 'chat']);
  const client = useQueryClient();
  const key = ['auto-mode-preferences', runtimeUrl];
  const query = useQuery({
    queryKey: key,
    queryFn: () => runtimeJson<Preferences>(runtimeUrl, path),
  });
  const save = useMutation({
    mutationFn: (preferences: Preferences) =>
      runtimeJson<Preferences>(runtimeUrl, path, { method: 'PUT', body: preferences }),
    onSuccess: (data) => client.setQueryData(key, data),
  });
  const disabled = !query.data || query.isError || save.isPending;
  const seconds = query.data?.question_timeout_seconds ?? 300;
  const durations = [...new Set([60, 120, 300, 600, 1800, 3600, seconds])].sort(
    (a, b) => a - b,
  );

  return (
    <SettingsSection title={t('chat:composer_mode_auto')}>
      <SettingsRow
        searchId="auto-question-timeout"
        title={<label htmlFor="auto-question-timeout">{t('auto_question_timeout')}</label>}
        description={<span id="auto-question-timeout-description">{t('auto_question_timeout_desc')}</span>}
        control={(
          <Switch
            id="auto-question-timeout"
            aria-describedby="auto-question-timeout-description"
            checked={query.data?.question_timeout_enabled ?? false}
            disabled={disabled}
            onCheckedChange={(enabled) =>
              query.data && save.mutate({ ...query.data, question_timeout_enabled: enabled })
            }
          />
        )}
      />
      <SettingsRow
        searchId="auto-question-wait"
        title={<label htmlFor="auto-question-duration">{t('auto_question_wait')}</label>}
        description={t('auto_question_timeout_result')}
        control={(
          <Select
            value={String(seconds)}
            disabled={disabled || !query.data?.question_timeout_enabled}
            onValueChange={(value) =>
              query.data && save.mutate({ ...query.data, question_timeout_seconds: Number(value) })
            }
          >
            <SelectTrigger id="auto-question-duration" className="h-8 w-full text-sm sm:w-44">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {durations.map((duration) => (
                <SelectItem key={duration} value={String(duration)}>
                  {t('auto_question_minutes', { count: duration / 60 })}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        )}
      />
      {(query.isError || save.isError) && (
        <div role="alert" className="flex items-center gap-2 px-3 py-3 text-xs text-destructive sm:px-4">
          {t('auto_question_save_error')}
          {query.isError && (
            <Button variant="ghost" size="xs" onClick={() => void query.refetch()}>
              {t('automatic_model_fallback_reload')}
            </Button>
          )}
        </div>
      )}
    </SettingsSection>
  );
}
