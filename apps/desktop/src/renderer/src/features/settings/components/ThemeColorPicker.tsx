import { useEffect, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { ChevronDownIcon } from 'lucide-react';
import { cn } from '@/lib/utils';
import { Button } from '@/ui/button';
import {
  ColorPicker,
  ColorPickerEyeDropper,
  ColorPickerFormat,
  ColorPickerHue,
  ColorPickerOutput,
  ColorPickerSelection,
} from '@/ui/color-picker';
import { Popover, PopoverContent, PopoverTrigger } from '@/ui/popover';

type ColorControlProps = {
  /** The control's id, so the settings row's label can point at it. */
  id: string;
  label: string;
  /** The color in effect. The control shows it and previews from it. */
  value: string;
  onValuePreview: (value: string) => void;
  onValueCommit: (value: string) => void;
  /** The colors this setting may take; the field shades the rest. */
  isAllowed?: (hex: string) => boolean;
};

/**
 * The color a control shows while it is being changed, split into
 * *previewing* and *committing*: the picker's `onChange` fires on every
 * pointer move, and writing each one to the preference store would hammer
 * localStorage. Theme tokens are applied live from the draft instead, and the
 * store is written when the interaction ends with a different color —
 * `onChangeEnd` (a release, an arrow key, the eyedropper, Enter or blur on the
 * hex field) or a quick choice.
 */
function useColorDraft(
  value: string,
  onValuePreview: (value: string) => void,
  onValueCommit: (value: string) => void,
) {
  const [draft, setDraft] = useState(value.toLowerCase());

  // An outside change (a preset, a reset, a pairing) has to reach the field. A
  // drag never triggers this, because the stored value only changes on commit.
  useEffect(() => {
    setDraft(value.toLowerCase());
  }, [value]);

  const preview = (next: string) => {
    const hex = next.toLowerCase();
    setDraft(hex);
    onValuePreview(hex);
  };

  const commit = (next: string) => {
    const hex = next.toLowerCase();
    setDraft(hex);
    onValuePreview(hex);
    // Focus passing through the hex field, or a drag that ends where it began,
    // changes nothing and so saves nothing.
    if (hex !== value.toLowerCase()) onValueCommit(hex);
  };

  return { draft, preview, commit };
}

/**
 * The field itself, from the app's ColorPicker parts: a saturation and
 * brightness area, the eyedropper and hue strip, then the color as hex, RGB or
 * HSL. The field's own marker shows the color, and the window previews it, so
 * there is no separate swatch. The parts own the interaction (pointer capture,
 * arrow keys, ARIA); this lays them out and keeps the draft model around them.
 */
function ColorFieldBody({
  id,
  label,
  draft,
  preview,
  commit,
  isAllowed,
  fieldClassName,
}: {
  id: string;
  label: string;
  draft: string;
  preview: (next: string) => void;
  commit: (next: string) => void;
  isAllowed?: (hex: string) => boolean;
  fieldClassName?: string;
}) {
  const { t } = useTranslation('settings');
  const labels = useMemo(() => ({
    field: label,
    hue: t('window_theme_color_hue'),
    eyedropper: t('window_theme_color_eyedropper'),
    format: t('window_theme_color_format'),
    hex: t('window_theme_color_hex'),
  }), [label, t]);
  return (
    <ColorPicker value={draft} onChange={preview} onChangeEnd={commit} labels={labels} isAllowed={isAllowed} className="gap-2.5">
      <ColorPickerSelection className={fieldClassName} />
      <div className="flex items-center gap-2">
        <ColorPickerEyeDropper />
        <ColorPickerHue className="flex-1" />
      </div>
      <div className="flex items-center gap-2">
        <ColorPickerOutput />
        <ColorPickerFormat id={`${id}-hex`} />
      </div>
    </ColorPicker>
  );
}

/** A color field always in view, like Arc's theme picker: drag and see the window change. */
export function ThemeColorField({
  id,
  label,
  value,
  isAllowed,
  onValuePreview,
  onValueCommit,
  className,
}: ColorControlProps & { className?: string }) {
  const { draft, preview, commit } = useColorDraft(value, onValuePreview, onValueCommit);
  return (
    <div id={id} className={cn('flex flex-col', className)}>
      {/* The card's field stays in view, so it gets more room to aim. */}
      <ColorFieldBody
        id={id}
        label={label}
        draft={draft}
        preview={preview}
        commit={commit}
        isAllowed={isAllowed}
        fieldClassName="h-40"
      />
    </div>
  );
}

/**
 * A color as a swatch button that opens the same field, for a draft that is
 * saved by its form (Customize Space's Save): every move sets the draft.
 */
export function ThemeColorPopover({
  id,
  label,
  value,
  onChange,
}: {
  id: string;
  label: string;
  value: string;
  onChange: (hex: string) => void;
}) {
  return (
    <Popover>
      <PopoverTrigger
        render={
          <Button
            id={id}
            type="button"
            variant="outline"
            size="sm"
            aria-label={label}
            className="h-8 shrink-0 gap-2 pl-1.5 pr-2"
          />
        }
      >
        <span
          aria-hidden
          className="size-5 shrink-0 rounded-full border border-edge shadow-xs"
          style={{ background: value }}
        />
        <span className="font-mono text-xs uppercase">{value}</span>
        <ChevronDownIcon size="1em" aria-hidden className="text-muted-foreground" />
      </PopoverTrigger>
      <PopoverContent align="start" className="flex w-72 flex-col gap-2.5 p-3">
        <span className="text-xs font-medium text-muted-foreground">{label}</span>
        <ColorFieldBody id={id} label={label} draft={value} preview={onChange} commit={onChange} />
      </PopoverContent>
    </Popover>
  );
}
