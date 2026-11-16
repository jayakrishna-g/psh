import { useId, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { useRendererPreferencesStore } from "@/state/preferences-store";
import { Switch } from "@/ui/switch";
import { Button } from "@/ui/button";
import { ToggleGroup, ToggleGroupItem } from "@/ui/toggle-group";
import { SettingsRow, SettingsSection } from "@/features/settings/components/settings-layout";
import { DEFAULT_DESKTOP_PET, type DesktopPetPreference } from "./pet-model";
import { usePetEnvironment } from "./use-pet-environment";
import { getElectronAPI } from "@/lib/rpc";
import { PetShortcutSettings } from "@/features/settings/components/PetShortcutSettings";
import { CodexPetPicker } from './CodexPetPicker';

export function DesktopPetSettings() {
  const preference = useRendererPreferencesStore((state) => state.desktopPet);
  const onChange = useRendererPreferencesStore(
    (state) => state.patchDesktopPet,
  );
  return (
    <DesktopPetSettingsPanel preference={preference} onChange={onChange}
      shortcutControl={<PetShortcutSettings />}
      onResetPosition={() => { void getElectronAPI().resetDesktopPetPosition(); }}>
      <CodexPetPicker preference={preference} onChange={onChange} />
    </DesktopPetSettingsPanel>
  );
}

export function DesktopPetSettingsPanel({
  preference,
  onChange,
  onResetPosition,
  shortcutControl,
  children,
}: {
  preference: DesktopPetPreference;
  onChange: (patch: Partial<DesktopPetPreference>) => void;
  onResetPosition?: () => void;
  shortcutControl?: ReactNode;
  /** More rows for the same group, such as the pet picker. */
  children?: ReactNode;
}) {
  const { t } = useTranslation("settings");
  const id = useId();
  const { reducedMotion } = usePetEnvironment();
  return (
    <SettingsSection title={t("pet_title")} description={t("pet_description")}>
      <SettingsRow
        searchId="pet-show"
        title={<label htmlFor={`${id}-enabled`}>{t("pet_show")}</label>}
        description={<span id={`${id}-enabled-description`}>{t("pet_show_description")}</span>}
        control={(
          <Switch
            id={`${id}-enabled`}
            aria-describedby={`${id}-enabled-description`}
            checked={preference.enabled}
            onCheckedChange={(enabled) => onChange({ enabled })}
          />
        )}
      />
      <SettingsRow
        searchId="pet-display"
        title={<span id={`${id}-display-label`}>{t("pet_display")}</span>}
        description={t("pet_display_description")}
        control={(
          <ToggleGroup
            type="single"
            variant="segmented"
            size="sm"
            className="w-fit flex-wrap"
            aria-labelledby={`${id}-display-label`}
            value={preference.displayMode}
            disabled={!preference.enabled}
            onValueChange={(displayMode) => {
              if (displayMode === 'always' || displayMode === 'shortcut') onChange({ displayMode });
            }}
          >
            <ToggleGroupItem value="always">{t("pet_display_always")}</ToggleGroupItem>
            <ToggleGroupItem value="shortcut">{t("pet_display_shortcut")}</ToggleGroupItem>
          </ToggleGroup>
        )}
      />
      {shortcutControl}
      <SettingsRow
        searchId="pet-animations"
        title={<label htmlFor={`${id}-animations`}>{t("pet_animations")}</label>}
        description={(
          <span id={`${id}-animations-description`}>
            {reducedMotion ? t("pet_system_reduced") : t("pet_animations_description")}
          </span>
        )}
        control={(
          <Switch
            id={`${id}-animations`}
            aria-describedby={`${id}-animations-description`}
            checked={preference.animations && !reducedMotion}
            disabled={!preference.enabled || reducedMotion}
            onCheckedChange={(animations) => onChange({ animations })}
          />
        )}
      />
      <SettingsRow
        searchId="pet-position"
        title={t("pet_position")}
        description={t("pet_position_description")}
        control={(
          <Button
            type="button"
            size="sm"
            variant="outline"
            disabled={!preference.enabled}
            onClick={() => {
              onChange({ position: { ...DEFAULT_DESKTOP_PET.position } });
              onResetPosition?.();
            }}
          >
            {t("pet_reset")}
          </Button>
        )}
      />
      {children}
    </SettingsSection>
  );
}
