import { useEffect, useId, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Folder } from 'lucide-react';
import {
  WORKSPACE_COLOR_IDS,
  WORKSPACE_ICON_IDS,
  isWorkspaceColorId,
  isWorkspaceIconId,
  workspaceEmojiGlyph,
  workspaceEmojiIcon,
  type WorkspaceAppearance,
} from '@shared/workspace-appearance';
import { Input } from '@/ui/input';
import { ToggleGroup, ToggleGroupItem } from '@/ui/toggle-group';
import { cn } from '@/lib/utils';
import {
  WORKSPACE_COLOR_CLASSES,
  WORKSPACE_ICON_COMPONENTS,
  workspaceIconLabel,
} from '../lib/workspace-icon-registry';

const DEFAULT_OPTION = 'default';

type WorkspaceAppearancePickerProps = {
  appearance: WorkspaceAppearance;
  onChange: (next: WorkspaceAppearance) => void;
  disabled?: boolean;
  /** Told whenever the emoji field holds text that isn't a single emoji. */
  onEmojiInvalidChange?: (invalid: boolean) => void;
};

/**
 * How a project looks in the sidebar, chat tabs and hover cards: one of the
 * built-in icons or any emoji, and an accent color. Shared by Project
 * settings and the add-project flows so both offer the same choices.
 */
export function WorkspaceAppearancePicker({
  appearance,
  onChange,
  disabled = false,
  onEmojiInvalidChange,
}: WorkspaceAppearancePickerProps) {
  const { t } = useTranslation('sidebar');
  const baseId = useId();
  const emojiId = `${baseId}-emoji`;
  const [emojiInput, setEmojiInput] = useState(() => workspaceEmojiGlyph(appearance.icon) ?? '');
  const emojiInvalid = emojiInput.trim() !== '' && !workspaceEmojiIcon(emojiInput);
  const selectedIcon = isWorkspaceIconId(appearance.icon)
    ? appearance.icon
    : appearance.icon ? '' : DEFAULT_OPTION;
  const selectedColor = appearance.color ?? DEFAULT_OPTION;

  // Follow the icon when it changes from outside the field — a built-in icon,
  // a reset, a draft restored on reopen — but keep the field's own spelling
  // of the emoji it just set.
  useEffect(() => {
    const glyph = workspaceEmojiGlyph(appearance.icon);
    setEmojiInput((current) => {
      if (!glyph) return '';
      return workspaceEmojiIcon(current) === appearance.icon ? current : glyph;
    });
  }, [appearance.icon]);
  useEffect(() => {
    onEmojiInvalidChange?.(emojiInvalid);
  }, [emojiInvalid, onEmojiInvalidChange]);

  return (
    <>
      <div className="flex min-w-0 flex-col gap-2">
        <div className="flex min-w-0 items-center justify-between gap-3">
          <h4 id={`${baseId}-icon`} className="text-xs font-medium text-muted-foreground">
            {t('workspace_icon')}
          </h4>
          <div className="flex items-center gap-2">
            <label htmlFor={emojiId} className="text-xs text-muted-foreground">
              {t('workspace_icon_emoji')}
            </label>
            <Input
              id={emojiId}
              value={emojiInput}
              disabled={disabled}
              inputMode="text"
              maxLength={16}
              // A monochrome glyph reads as a hint; a colour emoji
              // placeholder looks like a chosen value.
              placeholder="☺︎"
              aria-invalid={emojiInvalid}
              aria-describedby={emojiInvalid ? `${emojiId}-invalid` : undefined}
              onChange={(event) => {
                const value = event.target.value;
                setEmojiInput(value);
                const emojiIcon = workspaceEmojiIcon(value);
                if (emojiIcon) {
                  onChange({ ...appearance, icon: emojiIcon });
                } else if (!value.trim() && workspaceEmojiGlyph(appearance.icon)) {
                  onChange({ ...appearance, icon: undefined });
                }
              }}
              className="h-7 w-14 px-1 text-center placeholder:text-muted-foreground/50"
            />
          </div>
        </div>
        {emojiInvalid && (
          <p id={`${emojiId}-invalid`} className="text-xs text-destructive">
            {t('workspace_icon_emoji_invalid')}
          </p>
        )}
        <ToggleGroup
          type="single"
          appearance="plain"
          value={selectedIcon}
          onValueChange={(value) => {
            if (!value) return;
            setEmojiInput('');
            onChange({
              ...appearance,
              icon: value === DEFAULT_OPTION || !isWorkspaceIconId(value) ? undefined : value,
            });
          }}
          aria-labelledby={`${baseId}-icon`}
          className="grid max-h-40 min-w-0 grid-cols-[repeat(auto-fill,minmax(2rem,1fr))] justify-items-center gap-1 overflow-y-auto rounded-lg border border-border bg-muted/20 p-1.5"
          disabled={disabled}
        >
          <ToggleGroupItem
            value={DEFAULT_OPTION}
            aria-label={t('workspace_icon_default')}
            title={t('workspace_icon_default')}
            className={iconCellClassName}
          >
            <Folder aria-hidden className="size-4" />
          </ToggleGroupItem>
          {WORKSPACE_ICON_IDS.filter((id) => id !== 'folder').map((id) => {
            const Glyph = WORKSPACE_ICON_COMPONENTS[id];
            const label = workspaceIconLabel(id);
            return (
              <ToggleGroupItem
                key={id}
                value={id}
                aria-label={label}
                title={label}
                className={iconCellClassName}
              >
                <Glyph
                  aria-hidden
                  className={cn(
                    'size-4',
                    selectedIcon === id && appearance.color
                      ? WORKSPACE_COLOR_CLASSES[appearance.color].text
                      : undefined,
                  )}
                />
              </ToggleGroupItem>
            );
          })}
        </ToggleGroup>
      </div>

      <div className="flex min-w-0 flex-col gap-2">
        <h4 id={`${baseId}-color`} className="text-xs font-medium text-muted-foreground">
          {t('workspace_color')}
        </h4>
        <ToggleGroup
          type="single"
          appearance="plain"
          value={selectedColor}
          onValueChange={(value) => {
            if (!value) return;
            onChange({
              ...appearance,
              color: value === DEFAULT_OPTION || !isWorkspaceColorId(value) ? undefined : value,
            });
          }}
          aria-labelledby={`${baseId}-color`}
          className="flex min-w-0 flex-wrap justify-start gap-1.5"
          disabled={disabled}
        >
          <ToggleGroupItem
            value={DEFAULT_OPTION}
            aria-label={t('workspace_color_default')}
            title={t('workspace_color_default')}
            className={swatchCellClassName}
          >
            <span aria-hidden className="size-4 rounded-full border border-dashed border-muted-foreground/60" />
          </ToggleGroupItem>
          {WORKSPACE_COLOR_IDS.map((id) => (
            <ToggleGroupItem
              key={id}
              value={id}
              aria-label={workspaceIconLabel(id)}
              title={workspaceIconLabel(id)}
              className={swatchCellClassName}
            >
              <span aria-hidden className={cn('size-4 rounded-full', WORKSPACE_COLOR_CLASSES[id].swatch)} />
            </ToggleGroupItem>
          ))}
        </ToggleGroup>
      </div>
    </>
  );
}

const iconCellClassName = cn(
  'size-8 min-w-0 rounded-md p-0 text-muted-foreground hover:bg-hover hover:text-foreground',
  'data-pressed:state-selected data-pressed:text-foreground',
);

const swatchCellClassName = cn(
  'size-7 min-w-0 rounded-full p-0',
  'data-pressed:ring-2 data-pressed:ring-ring data-pressed:ring-offset-1 data-pressed:ring-offset-background',
);
