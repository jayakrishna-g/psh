import { useEffect, useId, useRef, useState, useSyncExternalStore } from 'react';
import { useTranslation } from 'react-i18next';
import { Loader2 } from 'lucide-react';
import { SPACE_ICONS, type SpaceSummary, type SpaceIcon as SpaceIconName } from '@shared/space-types';
import { ThemeColorPopover } from '@/features/settings/components/ThemeColorPicker';
import { legacySpaceTheme } from '@/lib/theme/legacy-migration';
import { BUILT_IN_THEMES } from '@/lib/theme/palettes';
import { getCustomThemes, subscribeToCustomThemes } from '@/lib/theme/palette';
import { useActiveSpace } from '@/providers/space-provider';
import { themeLabel } from '@/features/settings/components/theme/theme-label';
import { Button } from '@/ui/button';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/ui/dialog';
import { Field, FieldError, FieldGroup, FieldLabel } from '@/ui/form-field';
import { Input } from '@/ui/input';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/ui/select';
import { ToggleGroup, ToggleGroupItem } from '@/ui/toggle-group';
import { SpaceIcon } from './SpaceIcon';
import { settle } from '@/lib/settle';

const APP_THEME = '__app';
const LEGACY_COLORS = '__legacy';

/** Mounted per opening so Cancel never persists the preview. */
export function SpacePreferencesDialog({ space, onClose }: { space: SpaceSummary; onClose: () => void }) {
  const { t } = useTranslation('sidebar');
  const { t: tc } = useTranslation('common');
  const { updateSpacePreferences } = useActiveSpace();
  const id = useId();
  const [name, setName] = useState(space.name);
  const [icon, setIcon] = useState<SpaceIconName>(space.icon);
  // The Space's colour is its identity (the dot beside its name); the window
  // wears the theme picked here, or the app's.
  const [color, setColor] = useState(space.color);
  const customThemes = useSyncExternalStore(subscribeToCustomThemes, getCustomThemes, getCustomThemes);
  const legacy = space.themeId === undefined ? legacySpaceTheme({ ...space, accent: space.color }) : null;
  const [themeChoice, setThemeChoice] = useState<string>(
    space.themeId !== undefined ? space.themeId ?? APP_THEME
      : typeof legacy === 'string' ? legacy
        : legacy ? LEGACY_COLORS : APP_THEME,
  );
  const [saving, setSaving] = useState(false);
  const saveInFlight = useRef(false);
  const mounted = useRef(true);
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);
  const [error, setError] = useState<string | null>(null);

  return (
    <Dialog open onOpenChange={(open) => { if (!open && !saveInFlight.current) onClose(); }}>
      <DialogContent className="max-w-sm">
        <DialogHeader>
          <DialogTitle>{t('customize_space')}</DialogTitle>
          <DialogDescription>{t('customize_space_description')}</DialogDescription>
        </DialogHeader>
        <form className="flex flex-col gap-5" onSubmit={async (event) => {
          event.preventDefault();
          if (saveInFlight.current || !name.trim()) return;
          saveInFlight.current = true;
          setSaving(true);
          setError(null);
          const settled = await settle(async () => {
            await updateSpacePreferences(space.id, {
              name,
              icon,
              color,
              ...(themeChoice === LEGACY_COLORS ? {} : { themeId: themeChoice === APP_THEME ? null : themeChoice }),
            });
            if (mounted.current) onClose();
          });
          if (!settled.ok) {
            const failure = settled.error;
            if (mounted.current) setError(failure instanceof Error ? failure.message : String(failure));
          }
          saveInFlight.current = false;
          if (mounted.current) setSaving(false);
        }}>
          <div className="flex items-center gap-3 rounded-xl bg-muted/50 p-4">
            <span className="flex size-10 shrink-0 items-center justify-center rounded-xl text-foreground" style={{ backgroundColor: `${color}66` }}>
              <SpaceIcon name={icon} className="size-5" />
            </span>
            <div className="min-w-0">
              <div className="truncate text-sm font-medium">{name.trim() || space.name}</div>
              <div className="truncate text-xs text-muted-foreground">{space.connection ? `${space.connection.user}@${space.connection.host}` : t('local_space')}</div>
            </div>
          </div>
          <fieldset disabled={saving}>
          <FieldGroup className="gap-4">
            <Field>
              <FieldLabel htmlFor={`${id}-name`}>{t('space_name')}</FieldLabel>
              <Input id={`${id}-name`} value={name} onChange={(event) => setName(event.target.value)} maxLength={64} required autoComplete="off" />
            </Field>
            <Field>
              <FieldLabel id={`${id}-icons`}>{t('space_icon')}</FieldLabel>
              <ToggleGroup type="single" appearance="plain" value={icon} aria-labelledby={`${id}-icons`} className="flex-wrap justify-start gap-1" onValueChange={(value) => { if (value) setIcon(value as SpaceIconName); }}>
                {SPACE_ICONS.map((value) => (
                  <ToggleGroupItem key={value} value={value} aria-label={t(`space_icon_${value}`)} title={t(`space_icon_${value}`)} className="size-9 p-0">
                    <SpaceIcon name={value} className="size-4" />
                  </ToggleGroupItem>
                ))}
              </ToggleGroup>
            </Field>
            <Field>
              <FieldLabel htmlFor={`${id}-theme`}>{t('space_theme')}</FieldLabel>
              <Select value={themeChoice} onValueChange={setThemeChoice}>
                <SelectTrigger id={`${id}-theme`}><SelectValue /></SelectTrigger>
                <SelectContent>
                  <SelectItem value={APP_THEME}>{t('space_theme_app')}</SelectItem>
                  {legacy && typeof legacy !== 'string' && <SelectItem value={LEGACY_COLORS}>{t('space_theme_legacy')}</SelectItem>}
                  {[...BUILT_IN_THEMES, ...customThemes].map((theme) => (
                    <SelectItem key={theme.id} value={theme.id}>{themeLabel(t, theme)}</SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </Field>
            <Field className="flex-row! items-center gap-2">
              <ThemeColorPopover id={`${id}-custom-color`} label={t('space_custom_color')} value={color} onChange={setColor} />
              <FieldLabel htmlFor={`${id}-custom-color`} className="text-xs font-normal text-muted-foreground">{t('space_custom_color')}</FieldLabel>
            </Field>
            {error && <FieldError role="alert">{error}</FieldError>}
          </FieldGroup>
          </fieldset>
          <DialogFooter>
            <Button type="button" variant="ghost" disabled={saving} onClick={onClose}>{tc('cancel')}</Button>
            <Button type="submit" disabled={saving || !name.trim()}>{saving && <Loader2 className="size-4 animate-spin" />}{tc('save')}</Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
