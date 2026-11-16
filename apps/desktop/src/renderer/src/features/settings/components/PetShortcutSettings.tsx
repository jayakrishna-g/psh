import { useId, useState, type KeyboardEvent } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useTranslation } from 'react-i18next';
import { DEFAULT_GHOST_MODE_SHORTCUT } from '@shared/ghost-mode-types';
import { getElectronAPI } from '@/lib/rpc';
import { Button } from '@/ui/button';
import { SettingResetButton, SettingsRow } from './settings-layout';
import { bindingToElectronAccelerator, captureBinding, formatElectronAccelerator } from '../lib/shortcuts-store';

const queryKey = ['settings', 'ghost-mode-shortcut'] as const;

/** Main owns registration/persistence; both settings sections share this cache. */
export function usePetShortcut() {
  const queryClient = useQueryClient();
  const query = useQuery({
    queryKey,
    queryFn: () => getElectronAPI().getGhostModeShortcut(),
    staleTime: 30_000,
    retry: false,
  });
  const mutation = useMutation({
    mutationFn: (accelerator: string) => getElectronAPI().setGhostModeShortcut(accelerator),
    onSuccess: (settings) => { queryClient.setQueryData(queryKey, settings); },
  });
  return { query, mutation };
}

export function PetShortcutSettings() {
  const shortcut = usePetShortcut();
  return <PetShortcutField shortcut={shortcut} />;
}

export function PetShortcutField({ shortcut, label }: {
  shortcut: ReturnType<typeof usePetShortcut>;
  label?: string;
}) {
  const { t } = useTranslation(['settings', 'common']);
  const id = useId();
  const [capturing, setCapturing] = useState(false);
  const { query, mutation } = shortcut;
  const loading = query.isFetching && !query.data;
  const error = mutation.error?.message
    || (query.isError ? t('pet_shortcut_load_failed') : query.data?.error);

  const handleKey = (event: KeyboardEvent<HTMLButtonElement>) => {
    if (!capturing) return;
    if (event.key === 'Tab') {
      setCapturing(false);
      return; // Do not trap keyboard focus while recording.
    }
    event.preventDefault();
    event.stopPropagation();
    if (event.key === 'Escape') {
      setCapturing(false);
      return;
    }
    if (event.repeat) return;
    const binding = captureBinding(event.nativeEvent);
    const accelerator = binding && bindingToElectronAccelerator(binding);
    if (!accelerator) return;
    setCapturing(false);
    mutation.mutate(accelerator);
  };

  return (
    <SettingsRow
      searchId="pet-shortcut"
      title={<label htmlFor={id}>{label ?? t('pet_shortcut')}</label>}
      description={(
        <>
          <span id={`${id}-description`}>{t('pet_shortcut_description')}</span>
          {error && <span id={`${id}-error`} role="alert" className="mt-1 block text-destructive">{error}</span>}
        </>
      )}
      resetAction={query.data && query.data.accelerator !== DEFAULT_GHOST_MODE_SHORTCUT ? (
        <SettingResetButton
          label={label ?? t('pet_shortcut')}
          onClick={() => { setCapturing(false); mutation.mutate(DEFAULT_GHOST_MODE_SHORTCUT); }}
        />
      ) : null}
      control={(
        <Button
          id={id}
          type="button"
          variant="outline"
          size="sm"
          className="min-w-24 justify-end"
          disabled={loading || mutation.isPending}
          aria-invalid={Boolean(error)}
          aria-describedby={`${id}-description${error ? ` ${id}-error` : ''}`}
          onClick={() => {
            if (!query.data) { void query.refetch(); return; }
            mutation.reset();
            setCapturing(true);
          }}
          onBlur={() => setCapturing(false)}
          onKeyDown={handleKey}
        >
          {loading || mutation.isPending ? '…' : capturing ? t('press_keys')
            : query.data ? formatElectronAccelerator(query.data.accelerator) : t('common:retry')}
        </Button>
      )}
    />
  );
}
