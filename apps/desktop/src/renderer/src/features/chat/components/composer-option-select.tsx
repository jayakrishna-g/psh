import type { ReactNode } from 'react';
import type { IconType } from 'react-icons';
import { Select, SelectContent, SelectGroup, SelectItem, SelectLabel, SelectTrigger } from '@/ui/select';
import { cn } from '@/lib/utils';

export type ComposerOption = {
  value: string;
  icon: IconType;
  /** Drawn instead of ``icon``: an agent's own mark, say. */
  mark?: ReactNode;
  label: string;
  description?: string | null;
  /** Shown in place of the description, in warning colour, on an option that cannot be chosen. */
  unavailable?: string | null;
};

/**
 * A composer picker drawn like the mode picker: icon and name on the trigger,
 * and each option's icon, name and one-line description in the list. The
 * harness, Cairnly's approval modes and an external harness's own modes all use
 * it, so the row reads as one set of controls.
 */
export function ComposerOptionSelect({ value, options, onChange, ariaLabel, heading, disabled, title, size = 'default' }: {
  value: string;
  options: readonly ComposerOption[];
  onChange: (value: string) => void;
  ariaLabel?: string;
  /** A small heading over the list, saying what is being chosen. */
  heading?: string;
  disabled?: boolean;
  /** The trigger's tooltip, such as why it cannot change now. */
  title?: string;
  /** compact: a 20px trigger, for a banner row rather than the composer. */
  size?: 'default' | 'compact';
}) {
  const selected = options.find(option => option.value === value) ?? options[0];
  if (!selected) return null;
  const SelectedIcon = selected.icon;
  return (
    <Select value={value} onValueChange={next => onChange(next as string)} disabled={disabled}>
      <SelectTrigger aria-label={ariaLabel} title={title} className={cn("cairnly-chat-composer-control h-7 w-auto max-w-60 shrink-0 gap-2 rounded-md border-transparent bg-transparent py-0 pl-2 pr-2 text-xs leading-4 text-foreground/70 dark:text-muted-foreground shadow-none hover:bg-hover hover:text-foreground dark:hover:text-foreground focus:ring-0 data-popup-open:bg-pressed data-popup-open:text-foreground dark:data-popup-open:text-foreground [&>svg]:h-3.5 [&>svg]:w-3.5 [&>svg]:shrink-0", size === 'compact' && 'h-5 min-h-5 gap-1 px-1.5 sm:h-5 sm:min-h-5')}>
        <div className="flex min-w-0 items-center gap-1.5 leading-4">
          {selected.mark ?? <SelectedIcon className="size-3.5 shrink-0" aria-hidden />}
          <span className="inline-flex max-w-32 items-center truncate leading-4" data-composer-mode-label>{selected.label}</span>
        </div>
      </SelectTrigger>
      {/* Menu-sized rows, each description on one line: the list
          takes the width of its longest line instead of a fixed
          20rem that wrapped "Approve for me" onto two. */}
      <SelectContent className="max-h-72 w-auto p-1">
        <SelectGroup>
          {heading && <SelectLabel>{heading}</SelectLabel>}
          {options.map(option => {
            const OptionIcon = option.icon;
            return (
              <SelectItem
                key={option.value}
                value={option.value}
                textValue={option.label}
                disabled={Boolean(option.unavailable)}
                className="items-center py-1.5"
              >
                <span className="flex min-w-0 items-center gap-2 pr-1">
                  {option.mark
                    ? <span className="inline-flex shrink-0 text-muted-foreground">{option.mark}</span>
                    : <OptionIcon className="size-3.5 shrink-0 text-muted-foreground" aria-hidden />}
                  <span className="flex min-w-0 flex-col">
                    <span className="font-medium leading-5 text-foreground">{option.label}</span>
                    {option.unavailable ? (
                      <span className="whitespace-nowrap text-xs leading-snug text-warning">{option.unavailable}</span>
                    ) : option.description && (
                      <span className="whitespace-nowrap text-xs leading-snug text-muted-foreground">{option.description}</span>
                    )}
                  </span>
                </span>
              </SelectItem>
            );
          })}
        </SelectGroup>
      </SelectContent>
    </Select>
  );
}
