import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useTranslation } from 'react-i18next';
import { getElectronAPI } from '@/lib/rpc';
import { Button } from '@/ui/button';
import { SettingsRow } from '@/features/settings/components/settings-layout';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/ui/select';
import { NO_PET, type DesktopPetPreference } from './pet-model';

const queryKey = ['desktop-pet', 'library'] as const;

export function CodexPetPicker({ preference, onChange }: {
  preference: DesktopPetPreference;
  onChange: (patch: Partial<DesktopPetPreference>) => void;
}) {
  const { t } = useTranslation('settings');
  const client = useQueryClient();
  const library = useQuery({ queryKey, queryFn: () => getElectronAPI().listCodexPets(), retry: false });
  const importPet = useMutation({
    mutationFn: (kind: 'zip' | 'folder') => getElectronAPI().importCodexPet(kind),
    onSuccess: (pet) => {
      if (!pet) return;
      void client.invalidateQueries({ queryKey });
      onChange({ petKey: pet.key });
    },
  });
  const choices = library.data ?? [];
  const missing = preference.petKey !== NO_PET && !choices.some(({ key }) => key === preference.petKey);
  return (
    <>
      <SettingsRow
        searchId="pet-character"
        title={t('pet_character')}
        description={t('pet_character_description')}
        control={(
          <Select value={preference.petKey} onValueChange={(petKey) => onChange({ petKey })}>
            <SelectTrigger aria-label={t('pet_character')} className="h-8 w-full text-sm sm:w-48"><SelectValue /></SelectTrigger>
            <SelectContent>
              <SelectItem value={NO_PET}>{t('pet_character_none')}</SelectItem>
              {choices.map((pet) => <SelectItem key={pet.key} value={pet.key}>{pet.displayName}</SelectItem>)}
              {missing && <SelectItem value={preference.petKey} disabled>{t('pet_character_missing')}</SelectItem>}
            </SelectContent>
          </Select>
        )}
      />
      <SettingsRow
        title={t('pet_import_title')}
        description={t('pet_import_description')}
        control={(
          <>
            <Button type="button" size="sm" variant="outline" disabled={importPet.isPending}
              onClick={() => importPet.mutate('zip')}>{t('pet_import_zip')}</Button>
            <Button type="button" size="sm" variant="outline" disabled={importPet.isPending}
              onClick={() => importPet.mutate('folder')}>{t('pet_import_folder')}</Button>
            <Button type="button" size="sm" variant="ghost" disabled={library.isFetching}
              onClick={() => { void library.refetch(); }}>{t('pet_refresh_library')}</Button>
          </>
        )}
      >
        {(importPet.error || library.error) && (
          <p role="alert" className="mt-2 text-xs text-destructive">
            {importPet.error?.message || library.error?.message || t('pet_import_failed')}
          </p>
        )}
      </SettingsRow>
    </>
  );
}
