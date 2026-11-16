import { useEffect, useMemo, useState } from 'react';
import { createPortal } from 'react-dom';
import { useTranslation } from 'react-i18next';
import { AlertTriangleIcon, SparklesIcon, XIcon } from 'lucide-react';
import 'culori/css';
import { wcagContrast } from 'culori/fn';
import { ThemeColorPopover } from '@/features/settings/components/ThemeColorPicker';
import { notify } from '@/features/notifications/notification-toast';
import type { ThemeAppearance, ThemeColorRole, ThemeDefinition } from '@/lib/theme/palettes';
import { themeColorToHex } from '@/lib/theme/palette';
import {
  errorText,
  generateDraftAppearance,
  saveThemeDraft,
  setDraftFamily,
  setDraftRole,
  THEME_EDITOR_GROUPS,
  type ThemeDraft,
} from '@/lib/theme/editor-model';
import { endThemePreview, previewThemeColors } from '@/lib/theme/store';
import { Button } from '@/ui/button';
import { Field, FieldLabel } from '@/ui/form-field';
import { Input } from '@/ui/input';
import { Switch } from '@/ui/switch';
import { ToggleGroup, ToggleGroupItem } from '@/ui/toggle-group';

const hex = (value: string) => themeColorToHex(value)?.slice(0, 7) ?? '#000000';

/**
 * T3 Code's theme editor (ThemeEditorPanel.tsx): a floating panel that leaves
 * the app visible and paints the draft on it as it changes. Basic edits a
 * role family, Advanced every role; a background and an accent generate a
 * whole appearance. Closing without saving puts the stored theme back.
 */
export function ThemeEditorPanel({
  initial,
  onClose,
  onSaved,
}: {
  initial: ThemeDraft;
  onClose: () => void;
  onSaved: (theme: ThemeDefinition) => void;
}) {
  const { t } = useTranslation('settings');
  const [draft, setDraft] = useState(initial);
  const [appearance, setAppearance] = useState<ThemeAppearance>(initial.appearance);
  const [advanced, setAdvanced] = useState(false);
  const [filter, setFilter] = useState('');
  const colors = draft.colors[appearance];
  // The generator starts from the appearance on screen: its own background
  // and accent, picked up again when the light/dark switch moves.
  const [seeds, setSeeds] = useState<Partial<Record<ThemeAppearance, { background: string; accent: string }>>>({});
  const seed = seeds[appearance] ?? { background: hex(colors.canvas), accent: hex(colors.accent) };
  const setSeed = (next: { background: string; accent: string }) => setSeeds({ ...seeds, [appearance]: next });

  useEffect(() => {
    previewThemeColors(colors, appearance);
  }, [colors, appearance]);
  useEffect(() => () => endThemePreview(), []);

  const lowContrast = useMemo(
    () => wcagContrast(colors.text, colors.canvas) < 4.5 || wcagContrast(colors.messageActionForeground, colors.messageAction) < 4.5,
    [colors],
  );

  const save = () => {
    let saved: ThemeDefinition;
    try {
      saved = saveThemeDraft(draft);
    } catch (error) {
      notify.danger(t('theme_save_failed'), { description: errorText(error) });
      return;
    }
    onSaved(saved);
  };

  const query = filter.trim().toLowerCase();
  const matches = (role: string, label: string) => !query || role.toLowerCase().includes(query) || label.toLowerCase().includes(query);

  return createPortal(
    <aside
      role="dialog"
      aria-label={t(draft.editingId ? 'theme_editor_edit' : 'theme_editor_new')}
      className="fixed bottom-4 right-4 top-14 z-popover flex w-[22rem] flex-col overflow-hidden rounded-xl border border-border bg-popover text-popover-foreground shadow-elevation-3"
      onKeyDown={(event) => { if (event.key === 'Escape') onClose(); }}
    >
      <header className="flex items-center gap-2 border-b border-border px-4 py-3">
        <h2 className="min-w-0 flex-1 truncate text-sm font-medium">{t(draft.editingId ? 'theme_editor_edit' : 'theme_editor_new')}</h2>
        <Button type="button" size="icon" variant="ghost" className="size-7" aria-label={t('theme_editor_close')} onClick={onClose}>
          <XIcon className="size-4" aria-hidden />
        </Button>
      </header>

      <div className="flex min-h-0 flex-1 flex-col gap-4 overflow-y-auto px-4 py-3">
        <Field>
          <FieldLabel htmlFor="theme-editor-name">{t('theme_editor_name')}</FieldLabel>
          <Input id="theme-editor-name" value={draft.label} maxLength={48} onChange={(event) => setDraft({ ...draft, label: event.target.value })} />
        </Field>

        <div className="flex items-center gap-2">
          <ToggleGroup type="single" variant="segmented" size="sm" value={appearance} aria-label={t('mode')} className="flex-1"
            onValueChange={(next) => { if (next === 'light' || next === 'dark') setAppearance(next); }}>
            <ToggleGroupItem value="light" className="flex-1">{t('mode_light')}</ToggleGroupItem>
            <ToggleGroupItem value="dark" className="flex-1">{t('mode_dark')}</ToggleGroupItem>
          </ToggleGroup>
          <label className="flex items-center gap-1.5 text-xs text-muted-foreground">
            <Switch
              checked={draft.modes[appearance]}
              disabled={draft.modes[appearance] && !draft.modes[appearance === 'light' ? 'dark' : 'light']}
              onCheckedChange={(on) => setDraft({ ...draft, modes: { ...draft.modes, [appearance]: on === true } })}
            />
            {t('theme_editor_include')}
          </label>
        </div>

        <fieldset className="flex flex-col gap-2 rounded-lg border border-border p-3">
          <legend className="px-1 text-xs font-medium text-muted-foreground">{t('theme_editor_generate')}</legend>
          <ColorRow id="theme-seed-background" label={t('theme_role_background')} value={seed.background}
            onChange={(background) => setSeed({ ...seed, background })} />
          <ColorRow id="theme-seed-accent" label={t('theme_role_accent')} value={seed.accent}
            onChange={(accent) => setSeed({ ...seed, accent })} />
          <Button type="button" size="sm" variant="outline" className="gap-1.5"
            onClick={() => setDraft(generateDraftAppearance(draft, appearance, seed.background, seed.accent))}>
            <SparklesIcon className="size-3.5" aria-hidden />{t('theme_editor_generate_apply')}
          </Button>
        </fieldset>

        <div className="flex items-center gap-2">
          <ToggleGroup type="single" variant="segmented" size="sm" value={advanced ? 'advanced' : 'basic'} aria-label={t('theme_editor_detail')} className="flex-1"
            onValueChange={(next) => { if (next) setAdvanced(next === 'advanced'); }}>
            <ToggleGroupItem value="basic" className="flex-1">{t('theme_editor_basic')}</ToggleGroupItem>
            <ToggleGroupItem value="advanced" className="flex-1">{t('theme_editor_advanced')}</ToggleGroupItem>
          </ToggleGroup>
        </div>
        {advanced && (
          <Input aria-label={t('theme_editor_filter')} placeholder={t('theme_editor_filter')} value={filter} onChange={(event) => setFilter(event.target.value)} />
        )}

        {lowContrast && (
          <p role="status" className="flex items-center gap-1.5 rounded-md bg-warning-surface px-2 py-1.5 text-xs text-warning-foreground">
            <AlertTriangleIcon className="size-3.5 shrink-0" aria-hidden />{t('theme_editor_low_contrast')}
          </p>
        )}

        {THEME_EDITOR_GROUPS.map((group) => {
          const families = group.families.filter((family) => matches(family.roles.join(' '), t(`theme_role_${family.id}`)));
          if (families.length === 0) return null;
          return (
            <section key={group.id} className="flex flex-col gap-2">
              <h3 className="text-xs font-medium text-muted-foreground">{t(`theme_group_${group.id}`)}</h3>
              {families.flatMap((family) => advanced
                ? family.roles.filter((role) => matches(role, role)).map((role: ThemeColorRole) => (
                  <ColorRow key={role} id={`theme-role-${role}`} label={role} value={hex(colors[role])}
                    onChange={(value) => setDraft(setDraftRole(draft, appearance, role, value))} />
                ))
                : [(
                  <ColorRow key={family.id} id={`theme-family-${family.id}`} label={t(`theme_role_${family.id}`)} value={hex(colors[family.role])}
                    onChange={(value) => setDraft(setDraftFamily(draft, appearance, family.role, value))} />
                )])}
            </section>
          );
        })}
      </div>

      <footer className="flex justify-end gap-2 border-t border-border px-4 py-3">
        <Button type="button" variant="ghost" size="sm" onClick={onClose}>{t('theme_editor_cancel')}</Button>
        <Button type="button" size="sm" onClick={save} disabled={!draft.label.trim()}>{t('theme_editor_save')}</Button>
      </footer>
    </aside>,
    document.body,
  );
}

/** One colour as a labelled swatch that opens the app's picker. */
function ColorRow({ id, label, value, onChange }: { id: string; label: string; value: string; onChange: (hex: string) => void }) {
  return (
    <div className="flex items-center justify-between gap-3">
      <label htmlFor={id} className="min-w-0 truncate text-sm">{label}</label>
      <ThemeColorPopover id={id} label={label} value={value} onChange={onChange} />
    </div>
  );
}
