import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useTranslation } from 'react-i18next';
import { runtimeJson } from 'cairnly-runtime-bindings/api';
import { Button } from '@/ui/button';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/ui/select';
import { SettingResetButton, SettingsRow, SettingsSection } from './settings-layout';
import {
  checkinChoices,
  DEFAULT_GOAL_MODE,
  formatTokenBudget,
  GOAL_MODE_PATH,
  roundChoices,
  tokenChoices,
  type GoalModePreferences,
} from '../lib/goal-mode';

type Translate = (key: string, options?: Record<string, unknown>) => string;

const NO_TOKEN_BUDGET = 'none';

export function GoalModeSettings({ runtimeUrl }: { runtimeUrl: string }) {
  const { t } = useTranslation('settings');
  const client = useQueryClient();
  const key = ['goal-mode-preferences', runtimeUrl];
  const query = useQuery({
    queryKey: key,
    queryFn: () => runtimeJson<GoalModePreferences>(runtimeUrl, GOAL_MODE_PATH),
  });
  const save = useMutation({
    mutationFn: (preferences: GoalModePreferences) =>
      runtimeJson<GoalModePreferences>(runtimeUrl, GOAL_MODE_PATH, {
        method: 'PUT',
        body: preferences,
      }),
    onSuccess: (data) => client.setQueryData(key, data),
  });
  return (
    <GoalModeView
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
export function GoalModeView({
  t,
  preferences,
  disabled,
  failed,
  onChange,
  onReload,
}: {
  t: Translate;
  preferences: GoalModePreferences | undefined;
  disabled: boolean;
  failed: boolean;
  onChange: (change: Partial<GoalModePreferences>) => void;
  onReload?: () => void;
}) {
  const rounds = preferences?.max_rounds ?? DEFAULT_GOAL_MODE.max_rounds;
  const tokens = preferences ? preferences.max_tokens : DEFAULT_GOAL_MODE.max_tokens;
  const checkin = preferences?.checkin_minutes ?? DEFAULT_GOAL_MODE.checkin_minutes;
  const roundsLabel = t('goal_mode_rounds');
  const tokensLabel = t('goal_mode_tokens');
  const checkinLabel = t('goal_mode_checkin');
  return (
    <SettingsSection title={t('goal_mode')} description={t('goal_mode_desc')}>
      <SettingsRow
        searchId="goal-mode-rounds"
        title={<label htmlFor="goal-mode-rounds">{roundsLabel}</label>}
        description={t('goal_mode_rounds_desc')}
        resetAction={preferences && rounds !== DEFAULT_GOAL_MODE.max_rounds ? (
          <SettingResetButton
            label={roundsLabel}
            onClick={() => onChange({ max_rounds: DEFAULT_GOAL_MODE.max_rounds })}
          />
        ) : null}
        control={(
          <Select
            value={String(rounds)}
            disabled={disabled}
            onValueChange={(value) => onChange({ max_rounds: Number(value) })}
          >
            <SelectTrigger id="goal-mode-rounds" className="h-8 w-full text-sm sm:w-44">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {roundChoices(rounds).map((choice) => (
                <SelectItem key={choice} value={String(choice)}>
                  {t('goal_mode_rounds_value', { count: choice })}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        )}
      />
      <SettingsRow
        searchId="goal-mode-tokens"
        title={<label htmlFor="goal-mode-tokens">{tokensLabel}</label>}
        description={t('goal_mode_tokens_desc')}
        resetAction={preferences && tokens !== DEFAULT_GOAL_MODE.max_tokens ? (
          <SettingResetButton
            label={tokensLabel}
            onClick={() => onChange({ max_tokens: DEFAULT_GOAL_MODE.max_tokens })}
          />
        ) : null}
        control={(
          <Select
            value={tokens == null ? NO_TOKEN_BUDGET : String(tokens)}
            disabled={disabled}
            onValueChange={(value) =>
              onChange({ max_tokens: value === NO_TOKEN_BUDGET ? null : Number(value) })
            }
          >
            <SelectTrigger id="goal-mode-tokens" className="h-8 w-full text-sm sm:w-44">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value={NO_TOKEN_BUDGET}>{t('goal_mode_tokens_none')}</SelectItem>
              {tokenChoices(tokens).map((choice) => (
                <SelectItem key={choice} value={String(choice)}>
                  {t('goal_mode_tokens_value', { tokens: formatTokenBudget(choice) })}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        )}
      />
      <SettingsRow
        searchId="goal-mode-checkin"
        title={<label htmlFor="goal-mode-checkin">{checkinLabel}</label>}
        description={t('goal_mode_checkin_desc')}
        resetAction={preferences && checkin !== DEFAULT_GOAL_MODE.checkin_minutes ? (
          <SettingResetButton
            label={checkinLabel}
            onClick={() => onChange({ checkin_minutes: DEFAULT_GOAL_MODE.checkin_minutes })}
          />
        ) : null}
        control={(
          <Select
            value={String(checkin)}
            disabled={disabled}
            onValueChange={(value) => onChange({ checkin_minutes: Number(value) })}
          >
            <SelectTrigger id="goal-mode-checkin" className="h-8 w-full text-sm sm:w-44">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {checkinChoices(checkin).map((choice) => (
                <SelectItem key={choice} value={String(choice)}>
                  {t('goal_mode_checkin_value', { count: choice })}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        )}
      />
      {failed && (
        <div role="alert" className="flex items-center gap-2 px-3 py-3 text-xs text-destructive sm:px-4">
          {t('goal_mode_save_error')}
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
