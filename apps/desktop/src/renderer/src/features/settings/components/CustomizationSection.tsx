import { useEffect, useMemo, useRef } from 'react';
import { useTranslation } from 'react-i18next';
import { useIsMutating, useMutation, useQueryClient } from '@tanstack/react-query';
import { CircleAlertIcon, LoaderIcon, RotateCcwIcon, SaveIcon } from 'lucide-react';
import { toast } from 'sonner';
import {
  getCustomization,
  updateCustomization,
} from 'cairnly-runtime-bindings/api';
import type {
  CustomizationSettings,
  CustomizationTone,
} from 'cairnly-runtime-bindings/types';
import { queryKeys } from '@/lib/query-keys';
import { spaceCachedQueryOptions } from '@/lib/space-query-cache';
import { useSpaceCachedQuery } from '@/lib/use-space-cached-query';
import { useActiveSpace } from '@/providers/space-provider';
import { useUser } from '@/providers/host-state-provider';
import { useSpaceCustomizationDraft } from '@/features/spaces/use-space-page-view';
import type { CustomizationDraft } from '@/features/spaces/space-view-state';
import type { SpaceSummary } from '@shared/space-types';
import { Alert, AlertDescription, AlertTitle } from '@/ui/alert';
import { Button } from '@/ui/button';
import {
  Select,
  SelectContent,
  SelectGroup,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/ui/select';
import { Skeleton } from '@/ui/skeleton';
import { Textarea } from '@/ui/textarea';
import { SettingsRow, SettingsSection } from './settings-layout';

const MAX_CUSTOM_INSTRUCTIONS_CHARS = 8_000;
const DEFAULT_CUSTOMIZATION: CustomizationSettings = {
  tone: 'default',
  custom_instructions: '',
};

type CustomizationSectionProps = {
  runtimeUrl: string | null;
};

export function CustomizationSection({
  runtimeUrl,
}: CustomizationSectionProps) {
  const { activeSpace } = useActiveSpace();
  const user = useUser();
  const accountId = user?.id ?? user?.email ?? user?.username ?? user?.open_id;
  const target = useMemo(() => ({
    active: false,
    key: JSON.stringify([accountId, activeSpace.id, activeSpace.generation, runtimeUrl, activeSpace.connected]),
  }), [accountId, activeSpace.id, activeSpace.generation, runtimeUrl, activeSpace.connected]);
  const current = useRef(target);
  current.current = target;
  useEffect(() => {
    target.active = true;
    return () => { target.active = false; };
  }, [target]);
  if (!accountId) return null;
  // Transient feedback belongs to an exact target. Only user edits survive in
  // the account's Space view store; cached server settings stay in React Query.
  return <SpaceCustomizationForm
    key={target.key} isCurrent={() => target.active && current.current === target}
    accountId={accountId} space={activeSpace} runtimeUrl={runtimeUrl}
  />;
}

function SpaceCustomizationForm({ accountId, space, runtimeUrl, isCurrent }: CustomizationSectionProps & {
  accountId: string;
  space: SpaceSummary;
  isCurrent: () => boolean;
}) {
  const { t } = useTranslation('settings');
  const queryClient = useQueryClient();
  const [draft, updateDraft, clearDraft] = useSpaceCustomizationDraft(space);
  const connected = Boolean(runtimeUrl && space.connected && space.runtimeUrl === runtimeUrl);
  const options = spaceCachedQueryOptions({
    queryClient,
    scope: { accountId, spaceId: space.id, resource: ['customization'] },
    generation: space.generation,
    queryKey: queryKeys.customization(runtimeUrl),
    queryFn: () => getCustomization(runtimeUrl!),
    enabled: connected,
  });
  const customizationQuery = useSpaceCachedQuery({
    ...options,
    staleTime: 5_000,
    refetchOnWindowFocus: false,
  });
  const data = customizationQuery.presentationData;
  const readOnly = !connected || !customizationQuery.isSuccess || customizationQuery.isPlaceholderData || !customizationQuery.data;
  const values: CustomizationSettings = { ...DEFAULT_CUSTOMIZATION, ...data, ...draft };
  const hasDraft = Object.keys(draft).length > 0;
  const mutationKey = ['space-settings-save', accountId, space.id, 'customization'] as const;
  const isSaving = useIsMutating({ mutationKey, exact: true }) > 0;
  const cacheOwner = options.meta?.spaceCache;
  const mutation = useMutation({
    mutationKey,
    mutationFn: async ({ settings }: { settings: CustomizationSettings; submitted: CustomizationDraft }) => {
      await queryClient.cancelQueries({ queryKey: options.queryKey, exact: true });
      if (!isCurrent() || !connected || !runtimeUrl) throw new Error('Personalization target changed.');
      return updateCustomization(runtimeUrl, settings);
    },
    onSuccess: (saved, { submitted }) => {
      if (!isCurrent()) {
        void queryClient.invalidateQueries({
          predicate: query => typeof cacheOwner === 'string' && query.meta?.spaceCache === cacheOwner,
          refetchType: 'active',
        });
        return;
      }
      queryClient.setQueryData(options.queryKey, saved);
      clearDraft(submitted);
      toast.success(t('customization_saved'));
    },
  });

  const toneOptions = useMemo<Array<{ value: CustomizationTone; label: string }>>(
    () => [
      { value: 'default', label: t('customization_tone_default') },
      { value: 'concise', label: t('customization_tone_concise') },
      { value: 'friendly', label: t('customization_tone_friendly') },
      { value: 'professional', label: t('customization_tone_professional') },
    ],
    [t],
  );
  const isDirty = Boolean(
    hasDraft
    && (!data || (
      data.tone !== values.tone
      || data.custom_instructions !== values.custom_instructions
    )),
  );
  useEffect(() => {
    // A verified read can acknowledge a save completed while this form was
    // closed, but cannot clear a newer draft created by another mount.
    if (hasDraft && !readOnly && !isSaving && !isDirty) clearDraft(draft);
  }, [clearDraft, draft, hasDraft, isDirty, isSaving, readOnly]);

  const save = () => {
    if (!isCurrent() || !isDirty || readOnly || queryClient.isMutating({ mutationKey, exact: true }) > 0) return;
    mutation.mutate({ settings: values, submitted: draft });
  };
  const reset = () => {
    if (!isCurrent() || queryClient.isMutating({ mutationKey, exact: true }) > 0) return;
    clearDraft();
    mutation.reset();
  };

  const cacheMessage = !connected
    ? t(data || hasDraft ? 'customization_cache_saved' : 'customization_connect_to_load', { name: space.name })
    : customizationQuery.isError ? t(data || hasDraft ? 'customization_cache_failed' : 'customization_load_failed', { name: space.name })
      : customizationQuery.isCachedData ? t('customization_cache_refreshing', { name: space.name }) : null;

  const busy = readOnly || isSaving;
  return (
    <SettingsSection title={t('response_preferences')} description={t('response_preferences_desc')}>
      {cacheMessage && (
        <div className="px-3 py-3 sm:px-4">
          <Alert role="status">
            <AlertDescription className="flex flex-wrap items-center justify-between gap-3">
              <span>{cacheMessage}</span>
              {connected && customizationQuery.isError && <Button variant="outline" size="sm"
                aria-label={t('customization_retry_label')} disabled={customizationQuery.isFetching}
                onClick={() => { if (isCurrent() && !customizationQuery.isFetching) void customizationQuery.refetch(); }}>
                {t('customization_retry')}
              </Button>}
            </AlertDescription>
          </Alert>
        </div>
      )}

      {customizationQuery.isLoading && !data && !hasDraft ? (
        <div className="flex flex-col gap-3 px-3 py-3 sm:px-4">
          <Skeleton className="h-9 w-full" />
          <Skeleton className="h-32 w-full" />
        </div>
      ) : data || hasDraft ? (
        <>
          <SettingsRow
            searchId="customization-tone"
            title={<label htmlFor="customization-tone">{t('customization_tone')}</label>}
            description={t('customization_tone_desc')}
            control={(
              <Select
                value={values.tone}
                disabled={busy}
                onValueChange={(tone: CustomizationTone) => {
                  if (isCurrent() && !readOnly && !isSaving) updateDraft(current => ({ ...current, tone }));
                }}
              >
                <SelectTrigger id="customization-tone" className="h-8 w-full text-sm sm:w-48">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectGroup>
                    {toneOptions.map((option) => (
                      <SelectItem key={option.value} value={option.value}>
                        {option.label}
                      </SelectItem>
                    ))}
                  </SelectGroup>
                </SelectContent>
              </Select>
            )}
          />
          <SettingsRow
            searchId="custom-instructions"
            title={<label htmlFor="customization-instructions">{t('customization_custom_instructions')}</label>}
            description={t('customization_custom_instructions_desc')}
          >
            <Textarea
              id="customization-instructions"
              className="mt-3"
              value={values.custom_instructions}
              readOnly={busy}
              maxLength={MAX_CUSTOM_INSTRUCTIONS_CHARS}
              rows={7}
              placeholder={t('customization_custom_instructions_placeholder')}
              onChange={(event) => {
                const customInstructions = event.target.value;
                if (isCurrent() && !readOnly && !isSaving) updateDraft(current => ({ ...current, custom_instructions: customInstructions }));
              }}
            />
            {mutation.isError && (
              <Alert variant="destructive" className="mt-3">
                <CircleAlertIcon size="1em" />
                <AlertTitle>{t('customization_save_failed')}</AlertTitle>
                <AlertDescription>{mutation.error.message}</AlertDescription>
              </Alert>
            )}
            <div className="mt-3 flex flex-wrap items-center justify-between gap-4">
              <span className="text-xs text-muted-foreground tabular-nums">
                {t('customization_character_count', {
                  count: values.custom_instructions.length,
                  limit: MAX_CUSTOM_INSTRUCTIONS_CHARS,
                })}
              </span>
              <div className="flex items-center gap-2">
                <Button type="button" variant="ghost" size="sm" disabled={!hasDraft || isSaving} onClick={reset}>
                  <RotateCcwIcon size="1em" data-icon="inline-start" />
                  {t('customization_reset')}
                </Button>
                <Button
                  type="button"
                  size="sm"
                  disabled={!isDirty || isSaving || readOnly}
                  onClick={save}
                >
                  {isSaving ? <LoaderIcon size="1em" data-icon="inline-start" className="animate-spin" /> : <SaveIcon size="1em" data-icon="inline-start" />}
                  {isSaving ? t('customization_saving') : t('customization_save')}
                </Button>
              </div>
            </div>
          </SettingsRow>
        </>
      ) : null}
    </SettingsSection>
  );
}
