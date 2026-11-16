import { useState, useSyncExternalStore } from 'react';
import { useTranslation } from 'react-i18next';
import { CheckIcon, CopyIcon, DownloadIcon, MonitorIcon, MoonIcon, PackagePlusIcon, PencilIcon, PlusIcon, SunIcon, Trash2Icon } from 'lucide-react';
import { notify } from '@/features/notifications/notification-toast';
import { downloadBlob } from '@/lib/download';
import { applyMode, type Mode } from '@/lib/themes';
import { BUILT_IN_THEMES, type ThemeAppearance, type ThemeDefinition } from '@/lib/theme/palettes';
import {
  getCustomThemes,
  getThemeDefinition,
  getThemeModes,
  removeCustomTheme,
  resolveThemeHalf,
  serializeThemeFile,
  subscribeToCustomThemes,
} from '@/lib/theme/palette';
import { draftFromTheme, type ThemeDraft } from '@/lib/theme/editor-model';
import { useTheme } from '@/lib/theme/store';
import { Button } from '@/ui/button';
import { useConfirmDialog } from '@/ui/confirm-dialog';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/ui/tooltip';
import { cn } from '@/lib/utils';
import { ThemeEditorPanel } from './ThemeEditorPanel';
import { ThemeImportDialog } from './ThemeImportDialog';
import { ThemePreview } from './ThemePreview';
import { themeLabel } from './theme-label';

const MODES = [
  { value: 'light', icon: SunIcon },
  { value: 'dark', icon: MoonIcon },
  { value: 'system', icon: MonitorIcon },
] as const satisfies ReadonlyArray<{ value: Mode; icon: typeof SunIcon }>;

/** The unthemed T3 Code palette's preference value: the mode alone. */
const T3_CODE = 'system';

/** A preference that is T3 Code's own palette rather than an installed theme. */
function isT3Palette(preference: string): boolean {
  return preference === 'light' || preference === 'dark' || preference === 'system';
}

function useCustomThemes(): ReadonlyArray<ThemeDefinition> {
  return useSyncExternalStore(subscribeToCustomThemes, getCustomThemes, getCustomThemes);
}

/**
 * Settings → Appearance → Theme, as T3 Code's ThemeSettings lays it out: the
 * mode, then the gallery (T3 Code's palette, the built-ins, the user's own).
 * The gallery follows the mode toggle (under System, the mode on screen): it
 * lists the themes that have that mode, and choosing one sets the theme for
 * that mode only, so light and dark are chosen apart. Contrast sits with the
 * Interface settings, as in T3.
 */
export function AppearanceThemeSection() {
  const { t } = useTranslation('settings');
  const theme = useTheme();
  const custom = useCustomThemes();
  const { confirm, confirmDialog } = useConfirmDialog();
  const [draft, setDraft] = useState<ThemeDraft | null>(null);
  const [importOpen, setImportOpen] = useState(false);
  const viewMode: ThemeAppearance = theme.appearanceMode === 'system' ? theme.resolvedTheme : theme.appearanceMode;
  const otherMode: ThemeAppearance = viewMode === 'dark' ? 'light' : 'dark';
  const effective = resolveThemeHalf(theme.theme, theme.themeHalves, viewMode);
  const selected = isT3Palette(effective) ? T3_CODE : effective;
  const every = [...BUILT_IN_THEMES, ...custom];
  const shown = every.filter((definition) => getThemeModes(definition).includes(viewMode));

  // Choosing sets this mode's theme and leaves the other mode's as it was.
  const choose = (definition: ThemeDefinition | null) => {
    if (definition) {
      theme.setThemeHalf(viewMode, definition.id);
      return;
    }
    // T3 Code's palette cannot be a half (halves are installed themes), so it
    // becomes the base, with the other mode's choice kept as its half.
    const other = resolveThemeHalf(theme.theme, theme.themeHalves, otherMode);
    theme.setTheme(T3_CODE);
    const keep = isT3Palette(other) ? null : getThemeDefinition(other);
    if (keep && getThemeModes(keep).includes(otherMode)) theme.setThemeHalf(otherMode, keep.id);
  };

  const exportTheme = (definition: ThemeDefinition) =>
    downloadBlob(new Blob([serializeThemeFile(definition)], { type: 'application/json' }), `${definition.id}.json`);

  const duplicate = (definition: ThemeDefinition | null) =>
    setDraft(draftFromTheme(definition, { duplicate: true, label: t('theme_copy_of', { name: themeLabel(t, definition) }) }));

  const remove = async (definition: ThemeDefinition) => {
    const ok = await confirm({
      title: t('theme_delete_title', { name: themeLabel(t, definition) }),
      description: t('theme_delete_body'),
      confirmLabel: t('theme_delete'),
      variant: 'destructive',
    });
    if (!ok) return;
    if (theme.theme === definition.id) theme.setTheme(T3_CODE);
    removeCustomTheme(definition.id);
  };

  // As T3 Code does: a one-mode theme takes that mode's half, a paired one
  // becomes the theme.
  const selectImported = (installed: ThemeDefinition): boolean => {
    const modes = getThemeModes(installed);
    if (modes.length === 1) {
      theme.setThemeHalf(modes[0]!, installed.id);
      notify.success(t('theme_added_one', { name: installed.label }), {
        description: t('theme_now_mode', { mode: t(`mode_${modes[0]!}`) }),
      });
      return true;
    }
    theme.setTheme(installed.id);
    notify.success(t('theme_added_one', { name: installed.label }), { description: t('theme_now_active') });
    return true;
  };

  const announceImported = (themes: ReadonlyArray<ThemeDefinition>, { updated }: { updated: boolean }) => {
    const title =
      themes.length === 1
        ? t(updated ? 'theme_updated_one' : 'theme_added_one', { name: themes[0]!.label })
        : t(updated ? 'theme_updated_many' : 'theme_added_many', { count: themes.length });
    notify.success(title, { description: themes.map((imported) => imported.label).join(', ') });
  };

  return (
    <section className="flex flex-col gap-6" aria-labelledby="appearance-theme-heading">
      <h3 id="appearance-theme-heading" className="sr-only">{t('theme_heading')}</h3>

      <div role="radiogroup" aria-label={t('mode')} className="grid w-full max-w-md grid-cols-3 gap-2">
        {MODES.map(({ value, icon: Icon }) => (
          <button
            key={value}
            type="button"
            role="radio"
            aria-checked={theme.appearanceMode === value}
            onClick={() => applyMode(value)}
            className={cn(
              'flex h-9 items-center justify-center gap-2 rounded-lg border text-sm transition-colors hover:bg-hover',
              theme.appearanceMode === value ? 'border-ring bg-selected font-medium' : 'border-border text-muted-foreground',
            )}
          >
            <Icon className="size-4" aria-hidden />
            {t(`mode_${value}`)}
          </button>
        ))}
      </div>

      <div className="flex flex-col gap-3">
        <div className="flex items-center justify-between gap-3">
          <h4 className="text-sm font-medium">{t(viewMode === 'dark' ? 'theme_heading_dark' : 'theme_heading_light')}</h4>
          <div className="flex items-center gap-1">
            <Button type="button" size="sm" variant="ghost" className="gap-1.5" onClick={() => setImportOpen(true)}>
              <PackagePlusIcon className="size-3.5" aria-hidden />{t('theme_add_from_vscode')}
            </Button>
            <Button type="button" size="sm" variant="outline" className="gap-1.5" onClick={() => duplicate(null)}>
              <PlusIcon className="size-3.5" aria-hidden />{t('theme_new')}
            </Button>
          </div>
        </div>
        <div role="radiogroup" aria-label={t('theme_heading')} className="grid grid-cols-[repeat(auto-fill,minmax(10.5rem,1fr))] gap-3">
          <ThemeCard
            label={themeLabel(t, null)}
            definition={null}
            appearance={viewMode}
            selected={selected === T3_CODE}
            onSelect={() => choose(null)}
            onDuplicate={() => duplicate(null)}
          />
          {shown.map((definition) => {
            const isCustom = custom.includes(definition);
            return (
              <ThemeCard
                key={definition.id}
                label={themeLabel(t, definition)}
                definition={definition}
                appearance={viewMode}
                selected={selected === definition.id}
                onSelect={() => choose(definition)}
                onDuplicate={() => duplicate(definition)}
                onExport={() => exportTheme(definition)}
                {...(isCustom ? { onEdit: () => setDraft(draftFromTheme(definition)), onDelete: () => void remove(definition) } : {})}
              />
            );
          })}
        </div>
      </div>

      {draft && (
        <ThemeEditorPanel
          key={draft.editingId ?? draft.label}
          initial={draft}
          onClose={() => setDraft(null)}
          onSaved={(saved) => {
            setDraft(null);
            const modes = getThemeModes(saved);
            if (modes.length === 1) theme.setThemeHalf(modes[0]!, saved.id);
            else theme.setTheme(saved.id);
          }}
        />
      )}
      <ThemeImportDialog
        open={importOpen}
        onOpenChange={setImportOpen}
        onImported={selectImported}
        onImportedMany={announceImported}
      />
      {confirmDialog}
    </section>
  );
}

function ThemeCard({
  label,
  definition,
  appearance,
  selected,
  onSelect,
  onDuplicate,
  onExport,
  onEdit,
  onDelete,
}: {
  label: string;
  definition: ThemeDefinition | null;
  appearance: ThemeAppearance;
  selected: boolean;
  onSelect: () => void;
  onDuplicate: () => void;
  onExport?: () => void;
  onEdit?: () => void;
  onDelete?: () => void;
}) {
  const { t } = useTranslation('settings');
  const actions = [
    onEdit && { label: t('theme_edit'), icon: PencilIcon, run: onEdit },
    { label: t('theme_duplicate'), icon: CopyIcon, run: onDuplicate },
    onExport && { label: t('theme_export'), icon: DownloadIcon, run: onExport },
    onDelete && { label: t('theme_delete'), icon: Trash2Icon, run: onDelete },
  ].filter((action): action is { label: string; icon: typeof PencilIcon; run: () => void } => Boolean(action));
  return (
    <div
      className={cn(
        'group relative flex flex-col overflow-hidden rounded-xl border transition-colors',
        selected ? 'border-ring ring-1 ring-ring' : 'border-border hover:border-edge',
      )}
    >
      <button type="button" role="radio" aria-checked={selected} aria-label={label} onClick={onSelect} className="flex flex-col text-left outline-offset-2">
        <ThemePreview definition={definition} appearance={appearance} />
        <span className="flex items-center gap-1.5 px-3 py-2 text-sm">
          <span className="flex min-w-0 flex-1 flex-col">
            <span className="truncate">{label}</span>
            {/* Where an installed theme came from: two extensions can ship
                themes with the same name. */}
            {definition?.collection && (
              <span className="truncate text-2xs text-muted-foreground">{definition.collection.label}</span>
            )}
          </span>
          {selected && <CheckIcon className="size-3.5 shrink-0 text-ring" aria-hidden />}
        </span>
      </button>
      <div className="absolute right-1.5 top-1.5 flex gap-0.5 rounded-md bg-popover/90 p-0.5 opacity-0 shadow-elevation-1 transition-opacity group-focus-within:opacity-100 group-hover:opacity-100">
        {actions.map(({ label: actionLabel, icon: Icon, run }) => (
          <Tooltip key={actionLabel}>
            <TooltipTrigger render={<Button type="button" size="icon" variant="ghost" className="size-6" aria-label={`${actionLabel} ${label}`} onClick={run} />}>
              <Icon className="size-3.5" aria-hidden />
            </TooltipTrigger>
            <TooltipContent>{actionLabel}</TooltipContent>
          </Tooltip>
        ))}
      </div>
    </div>
  );
}
