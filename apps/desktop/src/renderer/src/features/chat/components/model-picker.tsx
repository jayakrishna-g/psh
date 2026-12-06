import { defaultThinkingLevel, THINKING_LEVEL_DESCRIPTION_KEYS, THINKING_LEVEL_LABEL_KEYS } from './thinking-level';
import { modelDescription } from './model-description';
import { modelBrand } from './model-brand';
import { providerMeta } from './provider-meta';
import { useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import AnthropicBrand from '@thesvg/react/anthropic';
import GeminiBrand from '@thesvg/react/google-gemini';
import GroqBrand from '@thesvg/react/groq';
import OllamaBrand from '@thesvg/react/ollama';
import OpenaiBrand from '@thesvg/react/openai';
import OpenrouterBrand from '@thesvg/react/openrouter';
import {
  CheckIcon,
  ChevronDownIcon,
  CloudIcon,
  RefreshCwIcon,
  ServerIcon,
} from 'lucide-react';
import type { StoreLlm } from 'cairnly-runtime-bindings/types';
import cairnlyIcon from '@/assets/cairnly-icon.svg?url';
import { Button } from '@/ui/button';
import {
  DropdownMenu,
  DropdownMenuTrigger,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuSub,
  DropdownMenuSubTrigger,
  DropdownMenuSubContent,
} from '@/ui/dropdown-menu';
import { EmptyState } from '@/ui/empty-state';
import { Separator } from '@/ui/separator';
import { Alert, AlertDescription } from '@/ui/alert';
import { Slider } from '@/ui/slider';
import { formatTokenCount } from '@/lib/format-tokens';
import { cn } from '@/lib/utils';

function modelLabel(model: StoreLlm) {
  return model.display_name || model.model_name || model.llm_id;
}

function BrandMark({ iconKey, className }: { iconKey: string | null; className?: string }) {
  const props = { className, 'aria-hidden': true as const };
  switch (iconKey) {
    case 'cairnly':
      return <img src={cairnlyIcon} alt="" className={className} aria-hidden />;
    case 'openai':
      return <OpenaiBrand {...props} variant="light" fill="currentColor" />;
    case 'anthropic':
      return <AnthropicBrand {...props} variant="mono" fill="currentColor" />;
    case 'google':
      return <GeminiBrand {...props} variant="mono" fill="currentColor" />;
    case 'groq':
      return <GroqBrand {...props} />;
    case 'openrouter':
      return <OpenrouterBrand {...props} variant="mono" fill="currentColor" />;
    case 'ollama':
      return <OllamaBrand {...props} variant="mono" fill="currentColor" />;
    case 'cloud':
      return <CloudIcon size="1em" className={className} aria-hidden />;
    default:
      return <ServerIcon size="1em" className={className} aria-hidden />;
  }
}

type ModelGroup = {
  key: string;
  label: string;
  iconKey: string | null;
  models: StoreLlm[];
};

type ThinkingOption = {
  value: string;
  label: string;
  description: string;
};

/** Case-insensitive alphabetical sort by display label. */
function compareModels(a: StoreLlm, b: StoreLlm) {
  return modelLabel(a).localeCompare(modelLabel(b), undefined, {
    sensitivity: 'base',
  });
}

/**
 * Group models by provider, preserving the order providers first appear in.
 * Models within each provider are sorted alphabetically by display label.
 */
function groupByProvider(llms: StoreLlm[]): ModelGroup[] {
  const order: string[] = [];
  const byKey = new Map<string, ModelGroup>();
  for (const llm of llms) {
    const meta = providerMeta(llm.provider_kind);
    const key = `${llm.provider_kind ?? 'other'}:${llm.provider_id ?? ''}`;
    let group = byKey.get(key);
    if (!group) {
      // Prefer the server-derived provider label; fall back to the static kind label.
      group = {
        key,
        label: llm.provider_label || meta.label,
        iconKey: meta.iconKey,
        models: [],
      };
      byKey.set(key, group);
      order.push(key);
    }
    group.models.push(llm);
  }
  for (const group of byKey.values()) {
    group.models.sort(compareModels);
  }
  return order.map((key) => byKey.get(key)!);
}

export function ModelPicker({
  llms,
  value,
  onChange,
  onRefresh,
  isRefreshing,
  readOnly = false,
  canRefresh = true,
  thinkingOptions = [],
  thinkingValue = null,
  onThinkingChange,
  detail,
  ariaLabel,
  showModelBrand = false,
  className,
}: {
  llms: StoreLlm[];
  value: string;
  onChange: (llmId: string, effort?: string) => void;
  onRefresh: () => void;
  isRefreshing: boolean;
  readOnly?: boolean;
  canRefresh?: boolean;
  thinkingOptions?: readonly ThinkingOption[];
  thinkingValue?: string | null;
  onThinkingChange?: (value: string) => void;
  /** What a model's row and card say about it, for a catalog that has no
   *  context windows (an external harness describes its own models). */
  detail?: (llm: StoreLlm) => string | null;
  ariaLabel?: string;
  showModelBrand?: boolean;
  className?: string;
}) {
  const { t, i18n } = useTranslation('chat');
  const language = i18n.resolvedLanguage || i18n.language;
  const [open, setOpen] = useState(false);

  const groups = useMemo(() => groupByProvider(llms), [llms]);
  const selected = useMemo(() => llms.find((llm) => llm.llm_id === value) ?? null, [llms, value]);
  const selectedBrand = showModelBrand ? modelBrand(selected, value) : providerMeta(selected?.provider_kind).iconKey;

  const hasModels = llms.length > 0;
  const triggerLabel = selected ? modelLabel(selected)
    : readOnly && value ? value
      : hasModels ? t('select_model') : t('no_models');
  const selectedThinkingOption = thinkingOptions.find((option) => option.value === thinkingValue) ?? null;
  // While reconnecting, catalogue metadata may be absent or older than the
  // saved choice. Describe that choice without adding it as a selectable row.
  const retainedThinkingLabel = readOnly && value && thinkingValue
    ? (THINKING_LEVEL_LABEL_KEYS[thinkingValue] ? t(THINKING_LEVEL_LABEL_KEYS[thinkingValue]) : thinkingValue)
    : null;
  const selectedThinkingLabel = selectedThinkingOption?.label ?? retainedThinkingLabel;

  return (
    <DropdownMenu open={open} onOpenChange={setOpen}>
      <DropdownMenuTrigger
        className={cn(
          // Labelled composer controls read at 70% text in light (T3's new design).
          'cairnly-chat-composer-control flex h-7 max-w-[20rem] items-center gap-1.5 rounded-md px-2 text-xs leading-4 text-foreground/70 dark:text-muted-foreground outline-hidden transition-colors',
          // dark: outranks a bare hover:, so dark mode names its hover and open states too.
          'dark:hover:text-foreground dark:data-popup-open:text-foreground',
          'hover:bg-hover hover:text-foreground focus-visible:ring-1 focus-visible:ring-ring',
          'data-popup-open:bg-pressed data-popup-open:text-foreground',
          className,
        )}
        aria-label={ariaLabel ?? t('select_model')}
        data-model-picker-trigger
      >
        {(showModelBrand || selectedBrand) && <span data-model-brand={selectedBrand ?? 'generic'} className="inline-flex shrink-0"><BrandMark iconKey={selectedBrand} className="size-3.5 shrink-0" /></span>}
        <span className="truncate">{triggerLabel}</span>
        {selectedThinkingLabel && (
          <>
            <span className="shrink-0 text-muted-foreground/50" aria-hidden>
              ·
            </span>
            <span className="shrink-0">{selectedThinkingLabel}</span>
          </>
        )}
        <ChevronDownIcon className="size-3 shrink-0 opacity-60" />
      </DropdownMenuTrigger>
      <DropdownMenuContent align="start" sideOffset={6} className="w-64 p-1">
        {readOnly && hasModels && (
          <Alert role="status" className="mb-1">
            <AlertDescription>{t(isRefreshing ? 'model_catalog_verifying' : canRefresh ? 'model_catalog_retry' : 'model_catalog_connect')}</AlertDescription>
            {canRefresh && <Button type="button" variant="ghost" size="sm" className="col-start-2 w-fit" onClick={onRefresh} disabled={isRefreshing}>{t('refresh_models')}</Button>}
          </Alert>
        )}
        {hasModels ? (
          <>
            {/* The list itself, no search field: it is short enough to scan,
                and the menu's own type-ahead jumps to a model by name. */}
            <div className="scroll-fade-b max-h-64 overflow-y-auto overscroll-contain">
              {groups.map((group) => {
                const models = group.models;
                return (
                  <DropdownMenuGroup key={group.key}>
                    {models.map((previewed) => {
                      const previewIsSelected = previewed.llm_id === value;
                      const previewContext = formatTokenCount(previewed.context_length);
                      const defaultEffort = previewed.supports_reasoning
                        ? defaultThinkingLevel(previewed.reasoning_levels ?? [], previewed.default_reasoning_effort)
                        : null;
                      const rowEffort = previewed.supports_reasoning
                        ? previewIsSelected
                          ? (thinkingValue ?? defaultEffort)
                          : defaultEffort
                        : null;
                      const levelLabel = rowEffort
                        ? THINKING_LEVEL_LABEL_KEYS[rowEffort]
                          ? t(THINKING_LEVEL_LABEL_KEYS[rowEffort])
                          : rowEffort
                        : null;
                      const effortLabel =
                        levelLabel && rowEffort === defaultEffort
                          ? t('model_effort_default_label', { level: levelLabel })
                          : levelLabel;
                      const previewOptions = previewIsSelected
                        ? thinkingOptions
                        : (previewed.reasoning_levels ?? []).map((level) => ({
                            value: level,
                            label: THINKING_LEVEL_LABEL_KEYS[level] ? t(THINKING_LEVEL_LABEL_KEYS[level]) : level,
                            description: t(
                              THINKING_LEVEL_DESCRIPTION_KEYS[level] ?? 'composer_thinking_custom_description',
                            ),
                          }));
                      const previewOption = previewOptions.find((option) => option.value === rowEffort);
                      const previewIndex = Math.max(
                        previewOptions.findIndex((option) => option.value === rowEffort),
                        0,
                      );
                      const previewModality =
                        previewed.supports_image_input === true
                          ? t('model_multimodal')
                          : previewed.supports_image_input === false
                            ? t('model_text_only')
                            : t('model_modality_unknown');
                      return (
                        <DropdownMenuSub key={previewed.llm_id}>
                          <DropdownMenuSubTrigger
                            disabled={readOnly}
                            textValue={modelLabel(previewed)}
                            onClick={() => { if (!readOnly) onChange(previewed.llm_id); }}
                            onKeyDown={(event) => {
                              if (!readOnly && (event.key === 'Enter' || event.key === ' ')) onChange(previewed.llm_id);
                            }}
                            className="gap-2 rounded-lg px-2.5 py-2.5"
                          >
                            {showModelBrand && <span data-model-brand={modelBrand(previewed) ?? 'generic'} className="inline-flex shrink-0"><BrandMark iconKey={modelBrand(previewed)} className="size-4 shrink-0" /></span>}
                            <span className="flex min-w-0 flex-1 flex-col gap-1">
                              <span className="truncate">{modelLabel(previewed)}</span>
                              <span className="text-xs text-muted-foreground">
                                {[
                                  detail
                                    ? detail(previewed)
                                    : previewContext
                                      ? t('model_context_window', { size: previewContext })
                                      : t('model_context_unknown'),
                                  effortLabel,
                                ]
                                  .filter(Boolean)
                                  .join(' · ')}
                              </span>
                            </span>
                            {previewIsSelected && <CheckIcon className="size-3.5 text-primary" />}
                          </DropdownMenuSubTrigger>
                          <DropdownMenuSubContent
                            sideOffset={6}
                            collisionPadding={12}
                            className="w-[min(17rem,calc(100vw-2rem))] max-h-(--available-height) overflow-y-auto p-0"
                            onKeyDown={(event) => {
                              // Keep the effort slider reachable: menus normally suppress Tab.
                              if (event.key === 'Tab') {
                                const targets = Array.from(
                                  event.currentTarget.querySelectorAll<HTMLElement>(
                                    '[role="menuitem"], [role="slider"]',
                                  ),
                                );
                                const index = targets.indexOf(document.activeElement as HTMLElement);
                                const next =
                                  targets[(index + (event.shiftKey ? -1 : 1) + targets.length) % targets.length];
                                if (next) {
                                  event.preventDefault();
                                  event.stopPropagation();
                                  next.focus();
                                }
                              }
                            }}
                          >
                            <section className="flex min-w-0 flex-col" aria-label={t('model_details')}>
                              <div className="flex min-w-0 flex-1 flex-col gap-1.5 p-2.5">
                                <h3 className="wrap-break-word text-sm font-semibold tracking-tight">
                                  {modelLabel(previewed)}
                                </h3>
                                {modelDescription(previewed, language) && (
                                  <p className="max-h-28 overflow-y-auto whitespace-pre-wrap wrap-break-word text-xs leading-snug text-muted-foreground">
                                    {modelDescription(previewed, language)}
                                  </p>
                                )}
                                <p className="text-2xs text-muted-foreground tabular-nums">
                                  {detail
                                    ? detail(previewed)
                                    : [
                                        previewContext
                                          ? t('model_context_window', { size: previewContext })
                                          : t('model_context_unknown'),
                                        previewModality,
                                      ].join(' · ')}
                                </p>
                              </div>

                              <Separator />

                              <div className="flex flex-col gap-1.5 p-2.5" data-model-effort-section>
                                <div className="flex min-w-0 flex-wrap items-center justify-between gap-x-2 gap-y-1">
                                  <span className="text-xs font-medium">{t('composer_effort')}</span>
                                  {effortLabel && (
                                    <span className="text-2xs text-muted-foreground">{effortLabel}</span>
                                  )}
                                </div>
                                {previewed.supports_reasoning === true ? (
                                  previewOptions.length > 0 ? (
                                    <>
                                      <div className="flex flex-col gap-0.5">
                                        <Slider
                                          disabled={readOnly}
                                          onKeyDown={(event) => {
                                            if (
                                              [
                                                'ArrowLeft',
                                                'ArrowRight',
                                                'ArrowUp',
                                                'ArrowDown',
                                                'Home',
                                                'End',
                                              ].includes(event.key)
                                            )
                                              event.stopPropagation();
                                          }}
                                          variant="effort"
                                          markerCount={previewOptions.length * 2}
                                          min={0}
                                          max={previewOptions.length - 1}
                                          step={1}
                                          value={previewIndex}
                                          onValueChange={(nextIndex) => {
                                            if (readOnly) return;
                                            const nextOption = previewOptions[nextIndex];
                                            if (!nextOption) return;
                                            if (previewIsSelected) onThinkingChange?.(nextOption.value);
                                            else onChange(previewed.llm_id, nextOption.value);
                                          }}
                                          aria-label={t('composer_effort')}
                                          aria-valuetext={previewOption?.label}
                                        />
                                        <div className="flex items-center justify-between text-2xs font-medium text-muted-foreground">
                                          <span>{t('composer_effort_faster')}</span>
                                          <span>{t('composer_effort_smarter')}</span>
                                        </div>
                                      </div>
                                      {previewOption && (
                                        <p className="text-xs leading-snug text-muted-foreground">
                                          {previewOption.description}
                                        </p>
                                      )}
                                    </>
                                  ) : (
                                    <p className="text-xs leading-snug text-muted-foreground">
                                      {t('model_reasoning_unavailable')}
                                    </p>
                                  )
                                ) : (
                                  <p className="text-xs leading-snug text-muted-foreground">
                                    {t('model_reasoning_unavailable')}
                                  </p>
                                )}
                              </div>
                            </section>
                          </DropdownMenuSubContent>
                        </DropdownMenuSub>
                      );
                    })}
                  </DropdownMenuGroup>
                );
              })}
            </div>
          </>
        ) : (
          <EmptyState
            className="min-h-32 p-4"
            icon={ServerIcon}
            title={t('no_models_registry')}
            actions={
              <Button type="button" variant="outline" size="sm" onClick={onRefresh} disabled={!canRefresh || isRefreshing}>
                <RefreshCwIcon size="1em" data-icon="inline-start" className={cn(isRefreshing && 'animate-spin')} />
                {t('refresh_models')}
              </Button>
            }
          />
        )}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
