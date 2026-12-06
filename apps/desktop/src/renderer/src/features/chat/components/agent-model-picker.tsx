import { useState } from 'react';
import { CheckIcon, ChevronDownIcon } from 'lucide-react';
import type { HarnessChoice, HarnessOption } from 'cairnly-runtime-bindings/types';
import { Popover, PopoverContent, PopoverTrigger } from '@/ui/popover';
import { cn } from '@/lib/utils';

// T3 Code's model picker rows and group headers.
const ROW =
  'flex w-full shrink-0 cursor-pointer items-center gap-2 rounded-sm px-2 text-left text-sm text-foreground outline-none hover:bg-foreground/[0.09] focus-visible:bg-foreground/[0.09] disabled:cursor-default disabled:opacity-60';
const GROUP_LABEL = 'px-2 pt-1.5 pb-1 text-xs font-medium text-muted-foreground';

type Props = {
  /** The agent's model setting and the chat's pick of it. */
  model: HarnessOption;
  modelValue: string;
  onModelChange: (value: string) => void;
  readOnly: boolean;
};

/** Models in the agent's groups ("Standard", "Frontier"), in the order it lists them. */
function grouped(choices: readonly HarnessChoice[]): Array<{ label: string | null; models: HarnessChoice[] }> {
  const groups: Array<{ label: string | null; models: HarnessChoice[] }> = [];
  for (const choice of choices) {
    const label = choice.group ?? null;
    const last = groups.at(-1);
    if (last && last.label === label) last.models.push(choice);
    else groups.push({ label, models: [choice] });
  }
  return groups;
}

/**
 * An external agent's models, as T3 Code's model list has them: grouped as the
 * agent groups them, each with its description. Reasoning is its own picker.
 */
export function AgentModelPicker({ model, modelValue, onModelChange, readOnly }: Props) {
  const [open, setOpen] = useState(false);
  const picked = model.choices.find(choice => choice.value === modelValue);
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger
        disabled={readOnly}
        aria-label={model.name}
        data-model-picker-trigger
        className={cn(
          'cairnly-chat-composer-control flex h-7 shrink-0 items-center gap-1.5 rounded-md px-2 text-xs leading-4 text-foreground/70 dark:text-muted-foreground outline-hidden',
          'dark:hover:text-foreground dark:data-popup-open:text-foreground',
          'hover:bg-hover hover:text-foreground focus-visible:ring-1 focus-visible:ring-ring',
          'data-popup-open:bg-pressed data-popup-open:text-foreground',
        )}
      >
        <span className="max-w-40 truncate" data-composer-model-label>{picked?.name ?? modelValue}</span>
        <ChevronDownIcon className="size-3 shrink-0 opacity-60" />
      </PopoverTrigger>
      <PopoverContent side="top" align="start" className="w-auto max-w-[calc(100vw-2rem)] p-1">
        <div role="radiogroup" aria-label={model.name} className="scroll-fade-b flex max-h-80 w-60 flex-col gap-0.5 overflow-y-auto overscroll-contain">
          {grouped(model.choices).map(group => (
            <div key={group.label ?? ''} className="flex flex-col gap-0.5">
              {group.label && <div className={GROUP_LABEL}>{group.label}</div>}
              {group.models.map(choice => (
                <button
                  key={choice.value}
                  type="button"
                  role="radio"
                  aria-checked={choice.value === modelValue}
                  title={choice.description ?? undefined}
                  className={cn(ROW, 'py-1.5')}
                  onClick={() => {
                    if (choice.value !== modelValue) onModelChange(choice.value);
                    setOpen(false);
                  }}
                >
                  <span className="flex min-w-0 flex-1 flex-col">
                    <span className="truncate">{choice.name}</span>
                    {choice.description && (
                      <span className="truncate text-xs text-muted-foreground">{choice.description}</span>
                    )}
                  </span>
                  {choice.value === modelValue && <CheckIcon aria-hidden className="size-3.5 shrink-0" />}
                </button>
              ))}
            </div>
          ))}
        </div>
      </PopoverContent>
    </Popover>
  );
}
