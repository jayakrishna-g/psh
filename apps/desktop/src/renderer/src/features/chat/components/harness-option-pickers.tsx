import { Fragment } from 'react';
import { ChevronDownIcon } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import {
  BrainIcon,
  LoaderCircleIcon,
  MapIcon,
  ShieldCheckIcon,
  ShieldOffIcon,
  ShieldQuestionIcon,
  ShieldXIcon,
  SlidersHorizontalIcon,
  TriangleAlertIcon,
  ZapIcon,
} from 'lucide-react';
import type { IconType } from 'react-icons';
import type { HarnessChoice, HarnessOption } from 'cairnly-runtime-bindings/types';
import {
  DropdownMenu,
  DropdownMenuCheckboxItem,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuLabel,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/ui/dropdown-menu';
import { ComposerOptionSelect } from './composer-option-select';
import { AgentModelPicker } from './agent-model-picker';

type Props = {
  options: HarnessOption[];
  /** The chat's picks by option id; an option without one shows the agent's current value. */
  values: Record<string, string | boolean>;
  onChange: (optionId: string, value: string | boolean) => void;
  /** Cairnly's Plan mode is on: the agent's own plan mode is what runs. */
  planning: boolean;
  /** A mode pick, saying whether it is the agent's plan mode (Cairnly's Plan follows it). */
  onModeChange: (optionId: string, value: string, isPlan: boolean) => void;
  onRefresh: () => void;
  isRefreshing: boolean;
  /** The first answer has not come yet: the agent may be starting. */
  isLoading: boolean;
  /** Why the agent could not be asked (not signed in, say). */
  error: Error | null;
  harnessLabel: string;
  disabled: boolean;
};

/** An effort setting: ACP's `thought_level` category, or an agent's own name for it. */
function isEffort(option: HarnessOption): boolean {
  return option.type === 'select'
    && (option.category === 'thought_level' || /effort|thought|reasoning/i.test(option.id));
}

/** An agent's planning mode (Claude's and Qoder's `plan`, Roo's `architect`), as the runtime reads it. */
function isPlanChoice(choice: HarnessChoice): boolean {
  return [choice.value, choice.name].some(text => ['plan', 'planning', 'architect'].includes(text.toLowerCase()));
}

/** The approval posture an agent's mode names, drawn with Cairnly's mode icons. */
function modeIcon(choice: HarnessChoice): IconType {
  const text = `${choice.value} ${choice.name}`.toLowerCase();
  if (/plan|architect/.test(text)) return MapIcon;
  if (/bypass|yolo|dangerous/.test(text)) return ShieldOffIcon;
  if (/don.?t ?ask|refuse|deny/.test(text)) return ShieldXIcon;
  if (/auto|accept/.test(text)) return ShieldCheckIcon;
  return ShieldQuestionIcon;
}

/**
 * An external harness's own settings in the native composer's places: its
 * modes in the mode picker, its models (and effort) in the model picker, and
 * anything else it offers as a compact select after them.
 */
export function HarnessOptionPickers(props: Props) {
  const { options, isLoading, error, harnessLabel, onRefresh } = props;
  const { t } = useTranslation('chat');
  if (options.length === 0 && (isLoading || error)) {
    // Never an empty row: say the settings are coming, or why they are not.
    return (
      <button
        type="button"
        onClick={error ? onRefresh : undefined}
        disabled={!error}
        title={error ? `${error.message}\n${t('composer_harness_settings_retry')}` : undefined}
        className="cairnly-chat-composer-control inline-flex h-7 min-w-0 items-center gap-1.5 rounded-md px-2 text-xs text-foreground/70 hover:bg-hover hover:text-foreground disabled:hover:bg-transparent [&>svg]:size-3.5 [&>svg]:shrink-0"
        data-harness-settings-status={error ? 'error' : 'loading'}
      >
        {error ? <TriangleAlertIcon aria-hidden className="text-warning" /> : <LoaderCircleIcon aria-hidden className="animate-spin" />}
        <span className="truncate">
          {error
            ? t('composer_harness_settings_failed', { harness: harnessLabel })
            : t('composer_harness_settings_loading', { harness: harnessLabel })}
        </span>
      </button>
    );
  }
  return <HarnessSettings {...props} />;
}

function HarnessSettings({ options, values, onChange, planning, onModeChange, disabled }: Props) {
  const mode = options.find(option => option.category === 'mode' && option.type === 'select');
  const model = options.find(option => option.category === 'model' && option.type === 'select');
  const effort = options.find(option => option !== model && isEffort(option));
  const speed = options.filter(isSpeedSwitch);
  const rest = options.filter(
    option => option !== mode && option !== model && option !== effort && !speed.includes(option),
  );
  const valueOf = (option: HarnessOption) => values[option.id] ?? option.current_value;
  const planChoice = mode?.choices.find(isPlanChoice);

  // Memoized by the React Compiler, which derives it from `mode`.
  const modeOptions = mode?.choices.map(choice => ({ value: choice.value, icon: modeIcon(choice), label: choice.name, description: choice.description })) ?? [];
  return (
    <>
      {mode && (
        <ComposerOptionSelect
          value={planning && planChoice ? planChoice.value : String(valueOf(mode))}
          options={modeOptions}
          ariaLabel={mode.name}
          disabled={disabled}
          onChange={value => onModeChange(
            mode.id,
            value,
            mode.choices.some(choice => choice.value === value && isPlanChoice(choice)),
          )}
        />
      )}
      {model && (
        <AgentModelPicker
          model={model}
          modelValue={String(valueOf(model))}
          onModelChange={value => onChange(model.id, value)}
          readOnly={disabled}
        />
      )}
      {(effort || speed.length > 0) && (
        <AgentTraitsPicker
          effort={effort}
          speed={speed}
          valueOf={valueOf}
          onChange={onChange}
          disabled={disabled}
        />
      )}
      {rest.length > 0 && (
        <HarnessMoreSettings options={rest} valueOf={valueOf} onChange={onChange} disabled={disabled} />
      )}
    </>
  );
}

/** An on/off setting, whether the agent sends it as a boolean or as an On/Off select. */
function isSwitch(option: HarnessOption): boolean {
  if (option.type === 'boolean') return true;
  const values = option.choices.map(choice => choice.value.toLowerCase()).sort();
  return values.length === 2 && values[0] === 'off' && values[1] === 'on';
}

function isOn(option: HarnessOption, value: string | boolean): boolean {
  return value === true || (typeof value === 'string' && value.toLowerCase() === 'on');
}

/** The value that turns a switch on or off, in the agent's own form. */
function switchValue(option: HarnessOption, on: boolean): string | boolean {
  if (option.type === 'boolean') return on;
  return option.choices.find(choice => choice.value.toLowerCase() === (on ? 'on' : 'off'))?.value ?? (on ? 'on' : 'off');
}

/** A speed setting: Claude's and Codex's Fast switch, or Codex's service tiers. */
function isSpeedSwitch(option: HarnessOption): boolean {
  return /\b(fast|speed|turbo|service[ _]?tier)\b/i.test(`${option.id} ${option.name}`)
    && (isSwitch(option) || option.type === 'select');
}

/** An outlined "Default" beside the agent's own default choice, as T3 Code marks it. */
function DefaultBadge() {
  const { t } = useTranslation('chat');
  return (
    <span className="shrink-0 rounded-sm border border-border px-1 text-2xs leading-4 text-muted-foreground">
      {t('composer_effort_default')}
    </span>
  );
}

/**
 * The model's reasoning level and the agent's speed in one menu, as T3 Code's:
 * the levels by name under "Reasoning", the default marked, then the speed
 * choices. The trigger names the level, with a bolt while a fast speed is on.
 */
function AgentTraitsPicker({ effort, speed, valueOf, onChange, disabled }: {
  effort?: HarnessOption;
  speed: HarnessOption[];
  valueOf: (option: HarnessOption) => string | boolean;
  onChange: (optionId: string, value: string | boolean) => void;
  disabled: boolean;
}) {
  const { t } = useTranslation('chat');
  const level = effort?.choices.find(choice => choice.value === String(valueOf(effort)));
  // On for a Fast switch; for tiers, anything above the first (Standard).
  const fast = speed.some(option => isSwitch(option)
    ? isOn(option, valueOf(option))
    : option.choices[0] !== undefined && option.choices[0].value !== String(valueOf(option)));
  return (
    <DropdownMenu>
      <DropdownMenuTrigger
        disabled={disabled}
        aria-label={effort?.name ?? t('composer_speed')}
        className="cairnly-chat-composer-control flex h-7 shrink-0 items-center gap-1.5 rounded-md px-2 text-xs leading-4 text-foreground/70 dark:text-muted-foreground outline-hidden hover:bg-hover hover:text-foreground dark:hover:text-foreground data-popup-open:bg-pressed data-popup-open:text-foreground [&>svg]:size-3.5 [&>svg]:shrink-0"
        data-agent-traits
      >
        <BrainIcon aria-hidden />
        {level && <span data-composer-mode-label>{level.name}</span>}
        {fast && <ZapIcon aria-hidden className="fill-current" data-agent-fast />}
        <ChevronDownIcon aria-hidden className="opacity-60" />
      </DropdownMenuTrigger>
      <DropdownMenuContent align="start" side="top" sideOffset={6} className="w-60 p-1">
        {effort && (
          <DropdownMenuGroup>
            <DropdownMenuLabel>{effort.name}</DropdownMenuLabel>
            <DropdownMenuRadioGroup value={String(valueOf(effort))} onValueChange={next => onChange(effort.id, next as string)}>
              {effort.choices.map(choice => (
                <DropdownMenuRadioItem key={choice.value} value={choice.value} indicator="check">
                  <span className="flex min-w-0 items-center gap-2">
                    <span className="truncate">{choice.name}</span>
                    {choice.is_default && <DefaultBadge />}
                  </span>
                </DropdownMenuRadioItem>
              ))}
            </DropdownMenuRadioGroup>
          </DropdownMenuGroup>
        )}
        {speed.map((option, index) => {
          // A Fast switch reads as the two speeds it chooses between.
          const choices = isSwitch(option)
            ? [
                { value: 'off', name: t('composer_speed_standard'), description: null, is_default: false },
                { value: 'on', name: option.name.replace(/\s+mode$/i, ''), description: option.description ?? null, is_default: false },
              ]
            : option.choices;
          const value = isSwitch(option) ? (isOn(option, valueOf(option)) ? 'on' : 'off') : String(valueOf(option));
          return (
            <Fragment key={option.id}>
              {(effort || index > 0) && <DropdownMenuSeparator />}
              <DropdownMenuGroup>
                <DropdownMenuLabel>{isSwitch(option) ? t('composer_speed') : option.name}</DropdownMenuLabel>
                <DropdownMenuRadioGroup
                  value={value}
                  onValueChange={next => onChange(
                    option.id,
                    isSwitch(option) ? switchValue(option, next === 'on') : next as string,
                  )}
                >
                  {choices.map(choice => (
                    <DropdownMenuRadioItem key={choice.value} value={choice.value} indicator="check">
                      <span className="flex min-w-0 flex-col">
                        <span className="flex items-center gap-2">
                          <span className="truncate">{choice.name}</span>
                          {choice.is_default && <DefaultBadge />}
                        </span>
                        {choice.description && <span className="text-xs text-muted-foreground">{choice.description}</span>}
                      </span>
                    </DropdownMenuRadioItem>
                  ))}
                </DropdownMenuRadioGroup>
              </DropdownMenuGroup>
            </Fragment>
          );
        })}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

/**
 * Everything else an agent offers (Claude's Fast mode, Ultracode and agent
 * persona, say), in one menu where each setting is named: as separate
 * controls they read as unlabeled "Off" and "Default". The trigger names the
 * switches that are on, so a setting in force stays visible.
 */
function HarnessMoreSettings({ options, valueOf, onChange, disabled }: {
  options: HarnessOption[];
  valueOf: (option: HarnessOption) => string | boolean;
  onChange: (optionId: string, value: string | boolean) => void;
  disabled: boolean;
}) {
  const { t } = useTranslation('chat');
  const active = options.filter(option => isSwitch(option) && isOn(option, valueOf(option))).map(option => option.name);
  return (
    <DropdownMenu>
      <DropdownMenuTrigger
        disabled={disabled}
        aria-label={t('composer_harness_more_settings')}
        className="cairnly-chat-composer-control flex h-7 min-w-0 items-center gap-1.5 rounded-md px-2 text-xs leading-4 text-foreground/70 dark:text-muted-foreground outline-hidden hover:bg-hover hover:text-foreground dark:hover:text-foreground data-popup-open:bg-pressed data-popup-open:text-foreground [&>svg]:size-3.5 [&>svg]:shrink-0"
        data-harness-more-settings
      >
        <SlidersHorizontalIcon aria-hidden />
        <span className="max-w-40 truncate">{active.length ? active.join(', ') : t('composer_harness_more_settings')}</span>
        <ChevronDownIcon aria-hidden className="opacity-60" />
      </DropdownMenuTrigger>
      <DropdownMenuContent align="start" sideOffset={6} className="w-72 p-1">
        {options.map((option, index) => {
          const value = valueOf(option);
          return (
            <Fragment key={option.id}>
              {index > 0 && <DropdownMenuSeparator />}
              {isSwitch(option) ? (
                <DropdownMenuCheckboxItem
                  checked={isOn(option, value)}
                  onCheckedChange={checked => onChange(option.id, switchValue(option, checked))}
                  closeOnClick={false}
                >
                  <span className="flex min-w-0 flex-col">
                    <span>{option.name}</span>
                    {option.description && <span className="text-xs text-muted-foreground">{option.description}</span>}
                  </span>
                </DropdownMenuCheckboxItem>
              ) : (
                <DropdownMenuGroup>
                  <DropdownMenuLabel>
                    {option.name}
                    {option.description && <span className="block font-normal text-muted-foreground">{option.description}</span>}
                  </DropdownMenuLabel>
                  <DropdownMenuRadioGroup value={String(value)} onValueChange={next => onChange(option.id, next as string)}>
                    {option.choices.map(choice => (
                      <DropdownMenuRadioItem
                        key={choice.value}
                        value={choice.value}
                        closeOnClick={false}
                        title={choice.description ?? undefined}
                      >
                        <span className="flex min-w-0 flex-col">
                          <span>{choice.name}</span>
                          {/* A persona's description can be a page long: two lines, the rest on hover. */}
                          {choice.description && <span className="line-clamp-2 text-xs text-muted-foreground">{choice.description}</span>}
                        </span>
                      </DropdownMenuRadioItem>
                    ))}
                  </DropdownMenuRadioGroup>
                </DropdownMenuGroup>
              )}
            </Fragment>
          );
        })}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
