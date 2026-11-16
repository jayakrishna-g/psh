import { imageAssistanceChoices } from '../lib/image-assistance';
import { useEffect, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import AnthropicBrand from '@thesvg/react/anthropic';
import GeminiBrand from '@thesvg/react/google-gemini';
import GroqBrand from '@thesvg/react/groq';
import OllamaBrand from '@thesvg/react/ollama';
import OpenaiBrand from '@thesvg/react/openai';
import OpenrouterBrand from '@thesvg/react/openrouter';
import ZodBrand from '@thesvg/react/zod';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  CheckIcon,
  ChevronDownIcon,
  ChevronUpIcon,
  ChevronsUpDownIcon,
  CircleAlertIcon,
  CloudIcon,
  ExternalLinkIcon,
  EyeOffIcon,
  KeyRoundIcon,
  LayersIcon,
  LoaderIcon,
  PencilIcon,
  PlusIcon,
  RefreshCwIcon,
  SearchIcon,
  ServerIcon,
  ShieldCheckIcon,
  SlidersHorizontalIcon,
  Trash2Icon,
  XIcon,
} from 'lucide-react';
import {
  addLlmProviderModel,
  bulkDeleteLlmProviderModels,
  createLlmProvider,
  deleteLlmProvider,
  deleteLlmProviderModel,
  discoverLlmProviderModels,
  fetchLlmProviderPresets,
  fetchLlmProviders,
  refreshLlmCatalogAssets,
  updateLlmProvider,
  updateLlmProviderModel,
} from 'zod-runtime-bindings/api';
import type {
  DiscoveredLlmModel,
  LlmModelPricing,
  LlmProvider,
  LlmProviderKind,
  LlmProviderPreset,
} from 'zod-runtime-bindings/types';
import { Badge } from '@/ui/badge';
import { Button } from '@/ui/button';
import { settingElementId } from '../lib/settings-search-target';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/ui/dialog';
import { EmptyState } from '@/ui/empty-state';
import { Input } from '@/ui/input';
import { SegmentedControl } from '@/ui/segmented-control';
import { Skeleton } from '@/ui/skeleton';
import { Switch } from '@/ui/switch';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/ui/tooltip';
import { useConfirmDialog } from '@/ui/confirm-dialog';
import { notify } from '@/features/notifications/notification-toast';
import { parseContextWindowOverride } from '@/features/settings/lib/context-window';
import { llmProviderErrorMessage } from '@/features/settings/lib/llm-provider-error';
import { formatTokenCount } from '@/lib/format-tokens';
import { cn } from '@/lib/utils';
import zodIcon from '@/assets/zod-icon.svg?url';
import { settle } from '@/lib/settle';

const queryPresets = (runtimeUrl: string) => ['settings', 'llm-provider-presets', runtimeUrl] as const;
const queryProviders = (runtimeUrl: string) => ['settings', 'llm-providers', runtimeUrl] as const;

type AddForm = {
  kind: LlmProviderKind | null;
  apiKey: string;
  baseUrl: string;
  displayName: string;
};

type DiscoveredByProvider = Record<string, DiscoveredLlmModel[]>;
type ExpandedProviders = Record<string, boolean>;

/** A model in the unified per-provider list: its catalog metadata plus whether it is currently added (visible). */
type UnifiedModel = {
  key: string;
  label: string;
  modelName: string;
  contextLength: number | null;
  pricing: LlmModelPricing | null;
  registryModel: LlmProvider['models'][number] | null;
  supportsReasoning: boolean;
  reasoningLevels: string[] | null;
  supportsVisual: boolean;
  supportsMultipleSystemMessages: boolean;
  visible: boolean;
};

const INITIAL_FORM: AddForm = {
  kind: null,
  apiKey: '',
  baseUrl: '',
  displayName: '',
};

/** Default reasoning-effort vocabulary, matching the runtime's GENERIC_REASONING_LEVELS.
 * Applied when a custom model is marked reasoning-capable without an explicit override. */
const DEFAULT_REASONING_LEVELS = ['low', 'medium', 'high'] as const;

/** Parse a free-form levels field (comma/space separated) into a normalized unique list. */
function parseReasoningLevels(raw: string): string[] {
  const seen = new Set<string>();
  for (const piece of raw.split(/[\s,]+/)) {
    const level = piece.trim().toLowerCase();
    if (level) seen.add(level);
  }
  return [...seen];
}

function modelLabel(model: { display_name?: string | null; model_name?: string | null; llm_id?: string | null }) {
  return model.display_name || model.model_name || model.llm_id || 'Model';
}

type ModelFilter = 'all' | 'visible' | 'hidden';

type SortColumn = 'model' | 'input' | 'output' | 'context' | 'visibility';
type SortState = { column: SortColumn; direction: 'asc' | 'desc' };

/** Format an approximate USD-per-1M-token rate, e.g. 2.5 -> "$2.50", 0.075 -> "$0.075". */
function formatPrice(value: number | null | undefined): string | null {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) return null;
  if (value === 0) return '$0';
  return value < 0.1 ? `$${value.toFixed(3)}` : `$${value.toFixed(2)}`;
}

/** Tracks the app's resolved color scheme by observing the `dark` class on <html>. */
function useIsDarkMode() {
  const read = () =>
    typeof document !== 'undefined' && document.documentElement.classList.contains('dark');
  const [isDark, setIsDark] = useState(read);
  useEffect(() => {
    const root = document.documentElement;
    const observer = new MutationObserver(() => setIsDark(root.classList.contains('dark')));
    observer.observe(root, { attributes: true, attributeFilter: ['class'] });
    setIsDark(root.classList.contains('dark'));
    return () => observer.disconnect();
  }, []);
  return isDark;
}

/** WCAG relative luminance (0 = black, 1 = white) for a `#rrggbb` color. */
function hexLuminance(hex: string): number | null {
  const match = /^#?([0-9a-f]{6})$/i.exec(hex.trim());
  if (!match) return null;
  const int = parseInt(match[1], 16);
  const channels = [(int >> 16) & 255, (int >> 8) & 255, int & 255].map((value) => {
    const c = value / 255;
    return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * channels[0] + 0.7152 * channels[1] + 0.0722 * channels[2];
}

/**
 * Returns the brand color only when it stays legible against the tile surface
 * (`bg-background`); otherwise `undefined` so the icon inherits the foreground.
 * Keeps vivid brand marks (OpenAI, Anthropic…) while saving near-black/near-white
 * ones (OpenRouter, Ollama) from disappearing into the background.
 */
function useLegibleBrandColor(brandColor?: string | null) {
  const isDark = useIsDarkMode();
  return useMemo(() => {
    if (!brandColor) return undefined;
    const luminance = hexLuminance(brandColor);
    if (luminance == null) return undefined;
    if (isDark && luminance < 0.22) return undefined;
    if (!isDark && luminance > 0.8) return undefined;
    return brandColor;
  }, [brandColor, isDark]);
}

function ProviderBrandIcon({
  iconKey,
  label,
  className,
}: {
  iconKey: string | null | undefined;
  label: string;
  className?: string;
}) {
  const props = { className, role: 'img' as const, 'aria-label': label };
  switch (iconKey) {
    case 'zod':
      return <ZodBrand {...props} variant="mono" fill="currentColor" />;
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
    case 'openai_compatible':
      return <CloudIcon size="1em" className={className} aria-label={label} role="img" />;
    default:
      return <ServerIcon size="1em" className={className} aria-label={label} role="img" />;
  }
}

function BrandTile({
  iconKey,
  brandColor,
  label,
  size = 'md',
}: {
  iconKey: string | null | undefined;
  brandColor?: string | null;
  label: string;
  size?: 'sm' | 'md';
}) {
  const box = size === 'sm' ? 'size-9' : 'size-10';
  const icon = size === 'sm' ? 'size-5' : 'size-6';
  const legibleColor = useLegibleBrandColor(brandColor);
  return (
    <span
      className={cn(
        'flex shrink-0 items-center justify-center rounded-lg border border-border/60 bg-muted/40',
        box,
      )}
      style={legibleColor ? { color: legibleColor } : undefined}
    >
      <ProviderBrandIcon iconKey={iconKey} label={label} className={icon} />
    </span>
  );
}

function IconAction({
  label,
  onClick,
  disabled,
  destructive,
  children,
}: {
  label: string;
  onClick: () => void;
  disabled?: boolean;
  destructive?: boolean;
  children: React.ReactNode;
}) {
  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <Button
            variant="ghost"
            size="icon-sm"
            onClick={onClick}
            disabled={disabled}
            aria-label={label}
            className={cn(destructive && 'text-muted-foreground hover:text-destructive')}
          />
        }
      >
        {children}
      </TooltipTrigger>
      <TooltipContent>{label}</TooltipContent>
    </Tooltip>
  );
}

export function LlmProvidersSection({
  runtimeUrl,
  onReconnect,
  reconnecting = false,
}: {
  runtimeUrl: string;
  onReconnect?: () => Promise<void>;
  reconnecting?: boolean;
}) {
  const { t } = useTranslation('settings');
  const { t: te } = useTranslation('errors');
  const queryClient = useQueryClient();
  const { confirm, confirmDialog } = useConfirmDialog();
  const [addDialogOpen, setAddDialogOpen] = useState(false);
  const [form, setForm] = useState<AddForm>(INITIAL_FORM);
  const [discovered, setDiscovered] = useState<DiscoveredByProvider>({});
  const [expandedProviders, setExpandedProviders] = useState<ExpandedProviders>({});
  const [renameProvider, setRenameProvider] = useState<LlmProvider | null>(null);
  const [renameValue, setRenameValue] = useState('');
  // The custom-provider model whose request capabilities are being edited.
  const [editModel, setEditModel] = useState<{ provider: LlmProvider; model: UnifiedModel } | null>(null);

  const presetsQuery = useQuery({
    queryKey: queryPresets(runtimeUrl),
    queryFn: () => fetchLlmProviderPresets(runtimeUrl),
  });
  const providersQuery = useQuery({
    queryKey: queryProviders(runtimeUrl),
    queryFn: () => fetchLlmProviders(runtimeUrl, true),
  });

  useEffect(() => {
    setAddDialogOpen(false);
    setForm(INITIAL_FORM);
    setDiscovered({});
    setExpandedProviders({});
    setRenameProvider(null);
    setRenameValue('');
    setEditModel(null);
  }, [runtimeUrl]);

  const presets = presetsQuery.data?.providers ?? [];
  const userPresets = presets.filter((preset) => !preset.system_managed);
  const selectedPreset = presets.find((preset) => preset.kind === form.kind) ?? null;
  const providers = useMemo(() => providersQuery.data ?? [], [providersQuery.data]);

  const summary = useMemo(
    () => ({
      providers: providers.length,
      // Every model in a provider's registry is shown; "added" == "available".
      availableModels: providers.reduce((total, provider) => total + provider.models.length, 0),
    }),
    [providers],
  );

  const invalidateProviders = () => {
    void queryClient.invalidateQueries({ queryKey: queryProviders(runtimeUrl) });
    void queryClient.invalidateQueries({ queryKey: ['store-llms'] });
  };

  // Provider failures carry a stable `code` from the runtime; render them in
  // the UI language rather than showing the runtime's English sentence.
  const reportError = (error: unknown) => notify.danger(llmProviderErrorMessage(error, te));

  const discoverMutation = useMutation({
    mutationFn: async ({ providerId }: { providerId: string; silent?: boolean }) => {
      const models = await discoverLlmProviderModels(runtimeUrl, providerId);
      return { providerId, models };
    },
    onSuccess: ({ providerId, models }, variables) => {
      setDiscovered((current) => ({ ...current, [providerId]: models }));
      setExpandedProviders((current) => ({ ...current, [providerId]: true }));
      // Auto-refresh on section open is silent; explicit refreshes report their result.
      if (variables.silent) return;
      if (models.length > 0) {
        notify.success(t('llm_toast_models_found', { count: models.length }));
      } else {
        notify.info(t('llm_toast_no_models'));
      }
    },
    onError: reportError,
  });

  const createMutation = useMutation({
    mutationFn: async () => {
      if (!selectedPreset) return null;
      return await createLlmProvider(runtimeUrl, {
        kind: selectedPreset.kind,
        display_name: form.displayName || selectedPreset.display_name,
        base_url: selectedPreset.base_url_editable ? form.baseUrl || selectedPreset.base_url : undefined,
        api_key: selectedPreset.auth.type === 'none' ? undefined : form.apiKey,
      });
    },
    onSuccess: (provider) => {
      if (!provider) return;
      setAddDialogOpen(false);
      setForm(INITIAL_FORM);
      setExpandedProviders((current) => ({ ...current, [provider.id]: true }));
      notify.success(t('llm_toast_provider_added', { name: provider.display_name }));
      invalidateProviders();
      discoverMutation.mutate({ providerId: provider.id });
    },
    onError: reportError,
  });

  const refreshAssetsMutation = useMutation({
    mutationFn: async () => {
      return await refreshLlmCatalogAssets(runtimeUrl);
    },
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: queryPresets(runtimeUrl) });
      invalidateProviders();
    },
    onError: reportError,
  });

  const addModelMutation = useMutation({
    mutationFn: async ({
      providerId,
      model,
    }: {
      providerId: string;
      model: DiscoveredLlmModel;
      silent?: boolean;
    }) => {
      return await addLlmProviderModel(runtimeUrl, providerId, {
        model_name: model.model_name,
        display_name: model.display_name || model.model_name,
        context_length: model.context_length,
      });
    },
    onSuccess: (_data, variables) => {
      if (!variables.silent) notify.success(t('llm_toast_model_added'));
      invalidateProviders();
    },
    onError: reportError,
  });

  const deleteProviderMutation = useMutation({
    mutationFn: async (providerId: string) => {
      await deleteLlmProvider(runtimeUrl, providerId);
    },
    onSuccess: () => {
      notify.success(t('llm_toast_provider_deleted'));
      invalidateProviders();
    },
    onError: reportError,
  });

  const renameProviderMutation = useMutation({
    mutationFn: async ({ providerId, displayName }: { providerId: string; displayName: string }) => {
      return await updateLlmProvider(runtimeUrl, providerId, { display_name: displayName });
    },
    onSuccess: (provider) => {
      setRenameProvider(null);
      setRenameValue('');
      notify.success(t('llm_toast_provider_renamed', { name: provider.display_name }));
      invalidateProviders();
    },
    onError: reportError,
  });

  const deleteModelMutation = useMutation({
    mutationFn: async ({ providerId, llmId }: { providerId: string; llmId: string }) => {
      return await deleteLlmProviderModel(runtimeUrl, providerId, llmId);
    },
    onSuccess: () => {
      invalidateProviders();
    },
    onError: reportError,
  });

  const updateModelMutation = useMutation({
    mutationFn: async ({
      providerId,
      llmId,
      contextLength,
    }: {
      providerId: string;
      llmId: string;
      contextLength: number;
    }) => {
      return await updateLlmProviderModel(runtimeUrl, providerId, llmId, {
        context_length: contextLength,
      });
    },
    onSuccess: () => {
      notify.success(t('llm_toast_context_updated'));
      invalidateProviders();
    },
    onError: reportError,
  });

  const updateCapabilitiesMutation = useMutation({
    mutationFn: async ({
      providerId,
      llmId,
      supportsReasoning,
      reasoningLevels,
      supportsVisual,
      supportsMultipleSystemMessages,
      imageAssistanceModelId,
    }: {
      providerId: string;
      llmId: string;
      supportsReasoning: boolean;
      reasoningLevels: string[] | null;
      supportsVisual: boolean;
      supportsMultipleSystemMessages: boolean;
      imageAssistanceModelId: string | null;
    }) => {
      return await updateLlmProviderModel(runtimeUrl, providerId, llmId, {
        supports_reasoning: supportsReasoning,
        reasoning_levels: reasoningLevels,
        supports_image_input: supportsVisual,
        image_assistance_model_id: supportsVisual ? null : imageAssistanceModelId,
        supports_multiple_system_messages: supportsMultipleSystemMessages,
      });
    },
    onSuccess: () => {
      notify.success(t('llm_toast_capabilities_updated'));
      setEditModel(null);
      invalidateProviders();
    },
    onError: reportError,
  });

  const modelBusy =
    addModelMutation.isPending ||
    deleteModelMutation.isPending ||
    updateModelMutation.isPending ||
    updateCapabilitiesMutation.isPending;

  // A model's only state is membership: in the provider's registry == shown in
  // the picker. Toggling on adds it; toggling off removes it. Returns the
  // mutation promise so the caller can roll back its optimistic state on failure.
  const setModelVisible = (
    provider: LlmProvider,
    model: UnifiedModel,
    visible: boolean,
  ): Promise<unknown> => {
    const llmId = model.registryModel?.llm_id || model.registryModel?.id || '';
    if (visible) {
      if (!model.registryModel) {
        return addModelMutation.mutateAsync({
          providerId: provider.id,
          silent: true,
          model: {
            model_name: model.modelName,
            display_name: model.label,
            context_length: model.contextLength,
          },
        });
      }
    } else if (model.registryModel && llmId) {
      return deleteModelMutation.mutateAsync({ providerId: provider.id, llmId });
    }
    return Promise.resolve();
  };

  const setModelContextLength = (
    provider: LlmProvider,
    model: UnifiedModel,
    contextLength: number,
  ): Promise<unknown> => {
    const llmId = model.registryModel?.llm_id || model.registryModel?.id || '';
    if (!llmId) {
      return Promise.reject(new Error(t('llm_context_add_before_override')));
    }
    return updateModelMutation.mutateAsync({
      providerId: provider.id,
      llmId,
      contextLength,
    });
  };

  // Hide every model in one atomic request. A bulk delete avoids the
  // lost-update race that concurrent single deletes hit server-side. Rejects on
  // failure so the caller can roll back its optimistic state.
  const hideAllModels = async (provider: LlmProvider) => {
    if (provider.models.length === 0) return;
    const hidden = await settle(() => bulkDeleteLlmProviderModels(runtimeUrl, provider.id, null));
    if (!hidden.ok) reportError(hidden.error);
    invalidateProviders();
    if (!hidden.ok) throw hidden.error;
  };

  const addModelByName = (provider: LlmProvider, name: string) => {
    const model = name.trim();
    if (!model) return;
    addModelMutation.mutate({
      providerId: provider.id,
      model: { model_name: model, display_name: model },
    });
  };

  const requestDeleteProvider = async (provider: LlmProvider) => {
    const confirmed = await confirm({
      title: t('llm_confirm_delete_provider_title'),
      description: t('llm_confirm_delete_provider_desc', { name: provider.display_name }),
      confirmLabel: t('llm_confirm_delete'),
      cancelLabel: t('llm_cancel'),
      variant: 'destructive',
    });
    if (confirmed) deleteProviderMutation.mutate(provider.id);
  };

  const requestRenameProvider = (provider: LlmProvider) => {
    setRenameProvider(provider);
    setRenameValue(provider.display_name);
  };

  const openModelCapabilities = (provider: LlmProvider, model: UnifiedModel) => {
    if (!model.registryModel) return;
    setEditModel({ provider, model });
  };

  const saveModelCapabilities = (
    supportsReasoning: boolean,
    levelsText: string,
    supportsVisual: boolean,
    supportsMultipleSystemMessages: boolean,
    imageAssistanceModelId: string | null,
  ) => {
    if (!editModel) return;
    const llmId =
      editModel.model.registryModel?.llm_id || editModel.model.registryModel?.id || '';
    if (!llmId) return;
    // Levels default to the generic low/medium/high vocabulary. An explicit
    // override is only persisted when the field carries a non-default set;
    // empty or identical-to-default reverts to null so the runtime default applies.
    const parsed = parseReasoningLevels(levelsText);
    const isDefault =
      parsed.length === DEFAULT_REASONING_LEVELS.length &&
      parsed.every((level, index) => level === DEFAULT_REASONING_LEVELS[index]);
    const reasoningLevels = parsed.length === 0 || isDefault ? null : parsed;
    updateCapabilitiesMutation.mutate({
      providerId: editModel.provider.id,
      llmId,
      supportsReasoning,
      reasoningLevels,
      supportsVisual,
      supportsMultipleSystemMessages,
      imageAssistanceModelId,
    });
  };

  const selectPreset = (preset: LlmProviderPreset) => {
    setForm({
      kind: preset.kind,
      apiKey: '',
      baseUrl: preset.base_url ?? '',
      displayName: preset.display_name,
    });
  };

  const resetAddDialog = (open: boolean) => {
    setAddDialogOpen(open);
    if (!open) {
      setForm(INITIAL_FORM);
    }
  };

  const retryProviderLoad = async () => {
    if (onReconnect) {
      await onReconnect();
      return;
    }
    await Promise.all([
      providersQuery.refetch(),
      presetsQuery.refetch(),
    ]);
  };

  const toggleProvider = (provider: LlmProvider) => {
    const willExpand = !(expandedProviders[provider.id] ?? false);
    setExpandedProviders((current) => ({ ...current, [provider.id]: willExpand }));
    // Always pull a fresh model list from the provider when its section opens.
    if (willExpand && !provider.readonly && !discoverMutation.isPending) {
      discoverMutation.mutate({ providerId: provider.id, silent: true });
    }
  };

  const summaryText = t('llm_summary', {
    providers: summary.providers,
    models: summary.availableModels,
  });

  return (
    <div className="w-full space-y-2.5" id={settingElementId('llm-providers')}>
      <div className="flex flex-wrap items-start justify-between gap-4 px-3 sm:px-4">
        <div className="min-w-0">
          <h2 className="flex min-h-7 items-center text-sm font-normal text-foreground/70">{t('llm_providers')}</h2>
          <p className="max-w-2xl text-xs leading-normal text-muted-foreground/80">{t('llm_providers_desc')}</p>
          {providers.length > 0 && (
            <p className="mt-1 text-xs tabular-nums text-muted-foreground/70">{summaryText}</p>
          )}
        </div>
        <div className="flex min-h-7 shrink-0 items-center gap-1">
          <Button
            variant="ghost"
            size="xs"
            className="text-muted-foreground"
            onClick={() => refreshAssetsMutation.mutate()}
            disabled={providersQuery.isError || providersQuery.isFetching || refreshAssetsMutation.isPending}
          >
            <RefreshCwIcon
              className={cn(
                'size-3.5',
                (providersQuery.isFetching || refreshAssetsMutation.isPending) && 'animate-spin',
              )}
            />
            {t('llm_refresh')}
          </Button>
          <Button
            variant="ghost"
            size="xs"
            className="text-muted-foreground"
            onClick={() => setAddDialogOpen(true)}
            disabled={providersQuery.isError || presetsQuery.isError}
          >
            <PlusIcon className="size-3.5" />
            {t('llm_add_provider')}
          </Button>
        </div>
      </div>

      <section className="min-w-0 space-y-3">
        {providersQuery.isLoading ? (
          <ProviderSkeleton />
        ) : providersQuery.isError ? (
          <div className="flex items-start justify-between gap-4 rounded-md border border-destructive/20 bg-destructive/5 px-4 py-3">
            <div className="flex min-w-0 items-start gap-3">
              <CircleAlertIcon className="mt-0.5 size-4 shrink-0 text-destructive" />
              <div className="min-w-0">
                <h3 className="text-sm font-medium">{t('llm_load_error_title')}</h3>
                <p className="mt-0.5 text-xs text-muted-foreground">{t('llm_load_error_desc')}</p>
                <p className="mt-1 wrap-break-word font-mono text-xs text-destructive/80">
                  {providersQuery.error instanceof Error
                    ? providersQuery.error.message
                    : String(providersQuery.error)}
                </p>
              </div>
            </div>
            <Button
              type="button"
              variant="outline"
              size="sm"
              className="h-8 shrink-0 gap-1.5 text-xs"
              disabled={reconnecting || providersQuery.isFetching}
              onClick={() => void retryProviderLoad()}
            >
              <RefreshCwIcon
                className={cn(
                  'size-3.5',
                  (reconnecting || providersQuery.isFetching) && 'animate-spin',
                )}
              />
              {t('llm_try_again')}
            </Button>
          </div>
        ) : providers.length === 0 ? (
          <div className="rounded-xl border border-dashed border-border/60">
            <EmptyState
              icon={LayersIcon}
              title={t('llm_empty_title')}
              description={t('llm_empty_desc')}
              actions={
                <Button size="sm" className="gap-1.5" onClick={() => setAddDialogOpen(true)}>
                  <PlusIcon className="size-3.5" />
                  {t('llm_add_provider')}
                </Button>
              }
            />
          </div>
        ) : (
          providers.map((provider) => (
            <ProviderPanel
              key={provider.id}
              provider={provider}
              expanded={expandedProviders[provider.id] ?? false}
              catalog={discovered[provider.id] ?? []}
              catalogLoaded={provider.id in discovered}
              discovering={discoverMutation.isPending && discoverMutation.variables?.providerId === provider.id}
              discoverDisabled={discoverMutation.isPending}
              busyModel={modelBusy}
              onToggleExpanded={() => toggleProvider(provider)}
              onDiscover={() => discoverMutation.mutate({ providerId: provider.id })}
              onAddModel={(name) => addModelByName(provider, name)}
              onHideAll={() => hideAllModels(provider)}
              onSetModelVisible={(model, visible) => setModelVisible(provider, model, visible)}
              onSetModelContext={(model, contextLength) =>
                setModelContextLength(provider, model, contextLength)
              }
              onEditModelCapabilities={(model) => openModelCapabilities(provider, model)}
              onRenameProvider={() => requestRenameProvider(provider)}
              onDeleteProvider={() => void requestDeleteProvider(provider)}
            />
          ))
        )}
      </section>

      <AddProviderDialog
        open={addDialogOpen}
        presets={userPresets}
        selectedPreset={selectedPreset}
        form={form}
        loading={presetsQuery.isLoading}
        pending={createMutation.isPending}
        onOpenChange={resetAddDialog}
        onSelectPreset={selectPreset}
        onChange={setForm}
        onCreate={() => createMutation.mutate()}
      />

      <RenameProviderDialog
        provider={renameProvider}
        value={renameValue}
        pending={renameProviderMutation.isPending}
        onOpenChange={(open) => {
          if (!open && !renameProviderMutation.isPending) {
            setRenameProvider(null);
            setRenameValue('');
          }
        }}
        onChange={setRenameValue}
        onSave={() => {
          const displayName = renameValue.trim();
          if (!renameProvider || !displayName) return;
          renameProviderMutation.mutate({ providerId: renameProvider.id, displayName });
        }}
      />

      <ModelCapabilitiesDialog
        target={editModel}
        providers={providers}
        pending={updateCapabilitiesMutation.isPending}
        onOpenChange={(open) => {
          if (!open && !updateCapabilitiesMutation.isPending) setEditModel(null);
        }}
        onSave={saveModelCapabilities}
      />

      {confirmDialog}
    </div>
  );
}

function RenameProviderDialog({
  provider,
  value,
  pending,
  onOpenChange,
  onChange,
  onSave,
}: {
  provider: LlmProvider | null;
  value: string;
  pending: boolean;
  onOpenChange: (open: boolean) => void;
  onChange: (value: string) => void;
  onSave: () => void;
}) {
  const { t } = useTranslation('settings');
  const normalizedValue = value.trim();
  const canSave = Boolean(
    provider && normalizedValue && normalizedValue !== provider.display_name,
  );

  return (
    <Dialog open={provider != null} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle>{t('llm_rename_provider_title')}</DialogTitle>
          <DialogDescription>{t('llm_rename_provider_desc')}</DialogDescription>
        </DialogHeader>
        <form
          className="flex flex-col gap-4"
          onSubmit={(event) => {
            event.preventDefault();
            if (canSave && !pending) onSave();
          }}
        >
          <Field label={t('llm_field_name')}>
            <Input
              autoFocus
              value={value}
              onChange={(event) => onChange(event.target.value)}
              disabled={pending}
            />
          </Field>
          <DialogFooter>
            <Button
              type="button"
              variant="outline"
              onClick={() => onOpenChange(false)}
              disabled={pending}
            >
              {t('llm_cancel')}
            </Button>
            <Button type="submit" disabled={!canSave || pending}>
              {pending && <LoaderIcon size="1em" data-icon="inline-start" className="animate-spin" />}
              {t('llm_save_name')}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

/** Edit the request capabilities persisted for one custom provider model. */
function ModelCapabilitiesDialog({
  target,
  providers,
  pending,
  onOpenChange,
  onSave,
}: {
  target: { provider: LlmProvider; model: UnifiedModel } | null;
  providers: LlmProvider[];
  pending: boolean;
  onOpenChange: (open: boolean) => void;
  onSave: (
    supportsReasoning: boolean,
    levelsText: string,
    supportsVisual: boolean,
    supportsMultipleSystemMessages: boolean,
    imageAssistanceModelId: string | null,
  ) => void;
}) {
  const { t } = useTranslation('settings');
  const [supportsReasoning, setSupportsReasoning] = useState(false);
  const [levelsText, setLevelsText] = useState('');
  const [supportsVisual, setSupportsVisual] = useState(false);
  const [imageAssistanceModelId, setImageAssistanceModelId] = useState<string | null>(null);
  const [supportsMultipleSystemMessages, setSupportsMultipleSystemMessages] = useState(true);

  const key = target ? `${target.provider.id}:${target.model.key}` : null;
  const [loadedKey, setLoadedKey] = useState<string | null>(null);
  if (target && key !== loadedKey) {
    setLoadedKey(key);
    setSupportsReasoning(target.model.supportsReasoning);
    setSupportsVisual(target.model.supportsVisual);
    setImageAssistanceModelId(target.model.registryModel?.image_assistance_model_id ?? null);
    setSupportsMultipleSystemMessages(target.model.supportsMultipleSystemMessages);
    // Pre-fill with the model's saved vocabulary, or the default set when unset.
    const existing = target.model.reasoningLevels;
    setLevelsText(
      existing && existing.length > 0 ? existing.join(', ') : DEFAULT_REASONING_LEVELS.join(', '),
    );
  } else if (!target && loadedKey !== null) {
    setLoadedKey(null);
  }

  const modelName = target?.model.modelName ?? '';
  const imageChoices = imageAssistanceChoices(providers, target?.model.registryModel?.llm_id || target?.model.registryModel?.id || '');
  const canConfigureMultipleSystemMessages =
    target != null &&
    target.provider.kind !== 'anthropic' &&
    target.provider.kind !== 'google_gla';

  return (
    <Dialog open={target != null} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle>{t('llm_capabilities_edit_title')}</DialogTitle>
          <DialogDescription>{t('llm_capabilities_edit_desc')}</DialogDescription>
        </DialogHeader>
        <form
          className="flex flex-col gap-4"
          onSubmit={(event) => {
            event.preventDefault();
            if (!pending) {
              onSave(
                supportsReasoning,
                levelsText,
                supportsVisual,
                supportsMultipleSystemMessages,
                imageAssistanceModelId,
              );
            }
          }}
        >
          <div className="min-w-0 rounded-md border border-border/60 bg-muted/30 px-3 py-2">
            <div className="truncate text-sm font-medium">{target?.model.label}</div>
            {target && target.model.label !== modelName && (
              <div className="mt-0.5 truncate font-mono text-xs text-muted-foreground">{modelName}</div>
            )}
          </div>

          <div className="flex items-center justify-between gap-3">
            <div className="min-w-0">
              <div className="text-sm font-medium">{t('llm_reasoning_supports')}</div>
              <p className="mt-0.5 text-xs text-muted-foreground">{t('llm_reasoning_supports_hint')}</p>
            </div>
            <Switch
              checked={supportsReasoning}
              onCheckedChange={setSupportsReasoning}
              disabled={pending}
              aria-label={t('llm_reasoning_supports')}
            />
          </div>

          {supportsReasoning && (
            <Field label={t('llm_reasoning_levels')}>
              <Input
                autoFocus
                value={levelsText}
                onChange={(event) => setLevelsText(event.target.value)}
                disabled={pending}
                placeholder={DEFAULT_REASONING_LEVELS.join(', ')}
                aria-label={t('llm_reasoning_levels')}
              />
              <p className="mt-1.5 text-xs text-muted-foreground">{t('llm_reasoning_levels_hint')}</p>
            </Field>
          )}

          <div className="flex items-center justify-between gap-3">
            <div className="min-w-0">
              <div className="text-sm font-medium">{t('llm_visual_supports')}</div>
              <p className="mt-0.5 text-xs text-muted-foreground">
                {t('llm_visual_supports_hint')}
              </p>
            </div>
            <Switch
              checked={supportsVisual}
              onCheckedChange={setSupportsVisual}
              disabled={pending}
              aria-label={t('llm_visual_supports')}
            />
          </div>

          {!supportsVisual && (
            <Field label={t('llm_image_assistance_model')}>
              <select
                className="h-9 w-full rounded-md border border-input bg-background px-3 text-sm"
                value={imageAssistanceModelId ?? ''}
                onChange={(event) => setImageAssistanceModelId(event.target.value || null)}
                disabled={pending}
                aria-label={t('llm_image_assistance_model')}
              >
                <option value="">{t('llm_image_assistance_disabled')}</option>
                {imageAssistanceModelId && !imageChoices.some((choice) => choice.id === imageAssistanceModelId) && (
                  <option value={imageAssistanceModelId}>{t('llm_image_assistance_unavailable', { id: imageAssistanceModelId })}</option>
                )}
                {imageChoices.map((choice) => <option key={choice.id} value={choice.id}>{choice.label}</option>)}
              </select>
              <p className="mt-1.5 text-xs text-muted-foreground">{t('llm_image_assistance_hint')}</p>
            </Field>
          )}

          {canConfigureMultipleSystemMessages && (
            <div className="flex items-center justify-between gap-3">
              <div className="min-w-0">
                <div className="text-sm font-medium">{t('llm_multiple_system_messages')}</div>
                <p className="mt-0.5 text-xs text-muted-foreground">
                  {t('llm_multiple_system_messages_hint')}
                </p>
              </div>
              <Switch
                checked={supportsMultipleSystemMessages}
                onCheckedChange={setSupportsMultipleSystemMessages}
                disabled={pending}
                aria-label={t('llm_multiple_system_messages')}
              />
            </div>
          )}

          <DialogFooter>
            <Button
              type="button"
              variant="outline"
              onClick={() => onOpenChange(false)}
              disabled={pending}
            >
              {t('llm_cancel')}
            </Button>
            <Button type="submit" disabled={pending}>
              {pending && <LoaderIcon size="1em" data-icon="inline-start" className="animate-spin" />}
              {t('llm_capabilities_save')}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

function ProviderSkeleton() {
  return (
    <div className="space-y-3">
      {[0, 1].map((i) => (
        <div key={i} className="flex items-center gap-3 rounded-xl border border-border/60 bg-card/40 px-4 py-4 shadow-xs">
          <Skeleton className="size-10 rounded-lg" />
          <div className="flex-1 space-y-2">
            <Skeleton className="h-4 w-40" />
            <Skeleton className="h-3 w-56" />
          </div>
          <Skeleton className="h-8 w-28 rounded-md" />
        </div>
      ))}
    </div>
  );
}

function AddProviderDialog({
  open,
  presets,
  selectedPreset,
  form,
  loading,
  pending,
  onOpenChange,
  onSelectPreset,
  onChange,
  onCreate,
}: {
  open: boolean;
  presets: LlmProviderPreset[];
  selectedPreset: LlmProviderPreset | null;
  form: AddForm;
  loading: boolean;
  pending: boolean;
  onOpenChange: (open: boolean) => void;
  onSelectPreset: (preset: LlmProviderPreset) => void;
  onChange: (form: AddForm) => void;
  onCreate: () => void;
}) {
  const { t } = useTranslation('settings');
  const requiresApiKey = selectedPreset?.auth.type === 'api_key';
  const requiresBaseUrl = Boolean(selectedPreset?.base_url_editable && !selectedPreset.base_url);
  const canCreate = Boolean(
    selectedPreset &&
      (!requiresApiKey || form.apiKey.trim()) &&
      (!requiresBaseUrl || form.baseUrl.trim()),
  );

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="flex max-h-[86vh] max-w-3xl flex-col gap-0 overflow-hidden p-0">
        <DialogHeader className="space-y-1 border-b border-border/50 px-5 py-4">
          <DialogTitle className="text-sm">{t('llm_dialog_title')}</DialogTitle>
          <DialogDescription>{t('llm_dialog_desc')}</DialogDescription>
        </DialogHeader>

        <div className="min-h-0 flex-1 overflow-y-auto md:grid md:grid-cols-[minmax(240px,300px)_minmax(0,1fr)]">
          <div className="border-b border-border/50 p-2 md:border-b-0 md:border-r">
            <div className="grid gap-1">
              {presets.map((preset) => (
                <ProviderPresetTile
                  key={preset.kind}
                  preset={preset}
                  active={form.kind === preset.kind}
                  onClick={() => onSelectPreset(preset)}
                />
              ))}
              {loading && (
                <div className="px-2 py-4 text-sm text-muted-foreground">{t('llm_dialog_catalog_loading')}</div>
              )}
            </div>
          </div>

          <div className="min-w-0 p-5">
            {selectedPreset ? (
              <ProviderSetupForm preset={selectedPreset} form={form} onChange={onChange} />
            ) : (
              <div className="flex min-h-56 items-center justify-center rounded-lg border border-dashed border-border/60 px-6 text-center text-sm text-muted-foreground">
                {t('llm_dialog_select_hint')}
              </div>
            )}
          </div>
        </div>

        <DialogFooter className="shrink-0 border-t border-border/50 px-5 py-4">
          <Button variant="outline" onClick={() => onOpenChange(false)} disabled={pending}>
            {t('llm_cancel')}
          </Button>
          <Button className="gap-1.5" onClick={onCreate} disabled={pending || !canCreate}>
            {pending ? <LoaderIcon className="size-3.5 animate-spin" /> : <PlusIcon className="size-3.5" />}
            {t('llm_save_provider')}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

function ProviderPresetTile({
  preset,
  active,
  onClick,
}: {
  preset: LlmProviderPreset;
  active: boolean;
  onClick: () => void;
}) {
  const { t } = useTranslation('settings');
  const authLabel =
    preset.auth.type === 'none'
      ? t('llm_auth_none')
      : preset.auth.type === 'optional_api_key'
        ? t('llm_auth_optional')
        : t('llm_auth_required');

  return (
    <button
      type="button"
      onClick={onClick}
      className={cn(
        'group flex w-full items-center gap-3 rounded-md px-2.5 py-2.5 text-left transition-colors',
        active ? 'bg-accent text-accent-foreground ring-1 ring-inset ring-border' : 'hover:bg-hover',
      )}
    >
      <BrandTile iconKey={preset.icon_key} brandColor={preset.brand_color} label={preset.display_name} size="sm" />
      <span className="min-w-0 flex-1">
        <span className="flex items-center justify-between gap-2">
          <span className="truncate text-sm font-medium">{preset.display_name}</span>
          <Badge variant="outline" className="shrink-0 border-border/60 px-1.5 py-0 text-xs font-medium text-muted-foreground">
            {authLabel}
          </Badge>
        </span>
        <span className="mt-0.5 line-clamp-2 block text-xs leading-4 text-muted-foreground">
          {preset.description}
        </span>
      </span>
    </button>
  );
}

function ProviderSetupForm({
  preset,
  form,
  onChange,
}: {
  preset: LlmProviderPreset;
  form: AddForm;
  onChange: (form: AddForm) => void;
}) {
  const { t } = useTranslation('settings');
  return (
    <div className="space-y-5">
      <div className="flex items-start gap-3">
        <BrandTile iconKey={preset.icon_key} brandColor={preset.brand_color} label={preset.display_name} />
        <div className="min-w-0 flex-1">
          <div className="truncate text-sm font-semibold">{preset.display_name}</div>
          <p className="mt-1 text-sm leading-5 text-muted-foreground">{preset.description}</p>
        </div>
      </div>

      <div className="grid gap-4">
        <Field label={t('llm_field_name')}>
          <Input
            value={form.displayName}
            onChange={(event) => onChange({ ...form, displayName: event.target.value })}
          />
        </Field>

        {preset.base_url_editable ? (
          <Field label={t('llm_field_base_url')}>
            <Input
              value={form.baseUrl}
              onChange={(event) => onChange({ ...form, baseUrl: event.target.value })}
              placeholder={preset.base_url ?? 'https://example.com/v1'}
            />
          </Field>
        ) : (
          <Field label={t('llm_field_base_url')}>
            <div className="truncate rounded-md border border-border/60 bg-muted/30 px-3 py-2 font-mono text-xs text-muted-foreground">
              {preset.base_url}
            </div>
          </Field>
        )}

        {preset.auth.type !== 'none' && (
          <Field label={preset.auth.field_label ?? t('llm_field_api_key')}>
            <Input
              value={form.apiKey}
              onChange={(event) => onChange({ ...form, apiKey: event.target.value })}
              placeholder={preset.auth.placeholder ?? undefined}
              type="password"
              autoComplete="off"
            />
            {preset.auth.help && <p className="mt-1.5 text-xs text-muted-foreground">{preset.auth.help}</p>}
          </Field>
        )}
      </div>

      {(preset.auth.api_key_url || preset.docs_url) && (
        <div className="flex min-w-0 flex-wrap items-center gap-4 border-t border-border/50 pt-4 text-xs">
          {preset.auth.api_key_url && (
            <a
              href={preset.auth.api_key_url}
              target="_blank"
              rel="noreferrer"
              className="inline-flex items-center gap-1.5 text-muted-foreground transition-colors hover:text-foreground"
            >
              <KeyRoundIcon className="size-3.5" />
              {t('llm_key_page')}
            </a>
          )}
          {preset.docs_url && (
            <a
              href={preset.docs_url}
              target="_blank"
              rel="noreferrer"
              className="inline-flex items-center gap-1.5 text-muted-foreground transition-colors hover:text-foreground"
            >
              <ExternalLinkIcon className="size-3.5" />
              {t('llm_docs')}
            </a>
          )}
        </div>
      )}
    </div>
  );
}

function Field({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <label className="grid gap-1.5">
      <span className="text-xs font-medium text-muted-foreground">{label}</span>
      {children}
    </label>
  );
}

function ProviderPanel({
  provider,
  expanded,
  catalog,
  catalogLoaded,
  discovering,
  discoverDisabled,
  busyModel,
  onToggleExpanded,
  onDiscover,
  onAddModel,
  onHideAll,
  onSetModelVisible,
  onSetModelContext,
  onEditModelCapabilities,
  onRenameProvider,
  onDeleteProvider,
}: {
  provider: LlmProvider;
  expanded: boolean;
  catalog: DiscoveredLlmModel[];
  catalogLoaded: boolean;
  discovering: boolean;
  discoverDisabled: boolean;
  busyModel: boolean;
  onToggleExpanded: () => void;
  onDiscover: () => void;
  onAddModel: (name: string) => void;
  onHideAll: () => Promise<unknown> | void;
  onSetModelVisible: (model: UnifiedModel, visible: boolean) => Promise<unknown> | void;
  onSetModelContext: (model: UnifiedModel, contextLength: number) => Promise<unknown> | void;
  onEditModelCapabilities: (model: UnifiedModel) => void;
  onRenameProvider: () => void;
  onDeleteProvider: () => void;
}) {
  const { t } = useTranslation('settings');
  const visibleCount = provider.models.length;

  return (
    <article className="overflow-hidden rounded-xl border border-border/60 bg-card/40 shadow-xs">
      <header className="flex flex-wrap items-center justify-between gap-3 px-4 py-3">
        <button
          type="button"
          onClick={onToggleExpanded}
          className="flex min-w-0 flex-1 items-center gap-3 rounded-sm text-left outline-hidden focus-visible:ring-1 focus-visible:ring-ring"
          aria-expanded={expanded}
        >
          <ChevronDownIcon
            className={cn('size-4 shrink-0 text-muted-foreground transition-transform', !expanded && '-rotate-90')}
          />
          {/* The managed gateway uses the app icon instead of a brand glyph. */}
          {provider.kind === 'zod_gateway' ? (
            <span className="flex size-10 shrink-0 items-center justify-center overflow-hidden rounded-lg border border-border/60 bg-muted/40">
              <img src={zodIcon} alt="" aria-hidden className="size-6 object-contain" />
            </span>
          ) : (
            <BrandTile iconKey={provider.icon_key} brandColor={provider.brand_color} label={provider.display_name} />
          )}
          <span className="min-w-0">
            <span className="flex flex-wrap items-center gap-2">
              <span className="truncate text-sm font-semibold">{provider.display_name}</span>
              {provider.runtime_managed && (
                <Badge variant="secondary" className="gap-1 px-1.5 py-0 text-xs font-medium">
                  <ShieldCheckIcon className="size-3" />
                  {t('llm_badge_gateway')}
                </Badge>
              )}
              <Badge
                variant="outline"
                className="border-border/60 px-1.5 py-0 text-xs font-medium text-muted-foreground"
              >
                {provider.readonly ? t('llm_badge_readonly') : t('llm_badge_user')}
              </Badge>
            </span>
            <span className="mt-1 flex min-w-0 flex-wrap items-center gap-x-2 gap-y-0.5 text-xs text-muted-foreground">
              <span className="font-mono">{provider.kind}</span>
              {provider.base_url && (
                <>
                  <span aria-hidden>·</span>
                  <span className="max-w-full truncate font-mono">{provider.base_url}</span>
                </>
              )}
              <span aria-hidden>·</span>
              <span className="tabular-nums">{t('llm_provider_visible_count', { count: visibleCount })}</span>
              {!provider.readonly && (
                <>
                  <span aria-hidden>·</span>
                  <span className={cn('inline-flex items-center gap-1', !provider.has_api_key && 'text-warning')}>
                    <KeyRoundIcon className="size-3" />
                    {provider.has_api_key ? t('llm_api_key_saved') : t('llm_api_key_missing')}
                  </span>
                </>
              )}
            </span>
            {provider.unavailable_reason && (
              <span className="mt-1 block text-xs text-destructive">{provider.unavailable_reason}</span>
            )}
          </span>
        </button>

        {!provider.readonly && (
          <div className="flex shrink-0 items-center gap-1.5">
            <IconAction label={t('llm_rename_provider')} onClick={onRenameProvider}>
              <PencilIcon size="1em" />
            </IconAction>
            <Button variant="outline" size="sm" className="gap-1.5" onClick={onDiscover} disabled={discoverDisabled}>
              <RefreshCwIcon className={cn('size-3.5', discovering && 'animate-spin')} />
              {t('llm_refresh')}
            </Button>
            <IconAction label={t('llm_delete_provider')} onClick={onDeleteProvider} destructive>
              <Trash2Icon className="size-3.5" />
            </IconAction>
          </div>
        )}
      </header>

      {expanded && (
        <div className="border-t border-border/50">
          <ModelTable
            provider={provider}
            catalog={catalog}
            catalogLoaded={catalogLoaded}
            discovering={discovering}
            busyModel={busyModel}
            onAddModel={onAddModel}
            onHideAll={onHideAll}
            onSetModelVisible={onSetModelVisible}
            onSetModelContext={onSetModelContext}
            onEditModelCapabilities={onEditModelCapabilities}
          />
        </div>
      )}
    </article>
  );
}

/**
 * One approximate price (input or output) as its own grid cell. On narrow
 * layouts the column headers collapse, so a muted `mobileLabel` ("in"/"out") is
 * shown inline to keep the two numbers distinguishable.
 */
function PriceCell({
  mobileLabel,
  value,
  source,
}: {
  mobileLabel: string;
  value: number | null | undefined;
  source: LlmModelPricing['source'] | undefined;
}) {
  const { t } = useTranslation('settings');
  const str = formatPrice(value);
  const text = str === null ? '—' : str === '$0' ? t('llm_price_free') : str;
  const cell = (
    <span className="text-xs tabular-nums">
      <span className="mr-1 text-muted-foreground md:hidden">{mobileLabel}</span>
      <span className={cn(str === null ? 'text-muted-foreground' : 'text-foreground')}>{text}</span>
    </span>
  );
  if (str === null || !source) return cell;
  const sourceLabel = source === 'openrouter' ? 'OpenRouter' : 'LiteLLM';
  return (
    <Tooltip>
      <TooltipTrigger render={cell} />
      <TooltipContent>{t('llm_price_tooltip', { source: sourceLabel })}</TooltipContent>
    </Tooltip>
  );
}

function ContextLengthCell({
  model,
  editable,
  busy,
  onSave,
}: {
  model: UnifiedModel;
  editable: boolean;
  busy: boolean;
  onSave: (contextLength: number) => Promise<unknown> | void;
}) {
  const { t } = useTranslation('settings');
  const [editing, setEditing] = useState(false);
  const [saving, setSaving] = useState(false);
  const [draft, setDraft] = useState(model.contextLength?.toString() ?? '');
  const parsedDraft = parseContextWindowOverride(draft);

  useEffect(() => {
    if (!editing) setDraft(model.contextLength?.toString() ?? '');
  }, [editing, model.contextLength]);

  const cancel = () => {
    setDraft(model.contextLength?.toString() ?? '');
    setEditing(false);
  };

  const save = async () => {
    if (parsedDraft == null) return;
    if (parsedDraft === model.contextLength) {
      setEditing(false);
      return;
    }
    setSaving(true);
    // The parent reports the runtime error and leaves the editor open for correction/retry.
    await settle(async () => {
      await onSave(parsedDraft);
      setEditing(false);
    });
    setSaving(false);
  };

  if (editing) {
    return (
      <div className="flex items-center gap-1">
        <Input
          autoFocus
          type="number"
          min={1}
          step={1}
          value={draft}
          disabled={saving}
          aria-invalid={draft.length > 0 && parsedDraft == null}
          aria-label={t('llm_context_override_label', { model: model.label })}
          onChange={(event) => setDraft(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === 'Enter') {
              event.preventDefault();
              void save();
            } else if (event.key === 'Escape') {
              event.preventDefault();
              cancel();
            }
          }}
          className="h-7 min-w-0 px-1.5 text-xs tabular-nums"
        />
        <Button
          type="button"
          variant="ghost"
          size="icon-xs"
          disabled={saving || parsedDraft == null}
          onClick={() => void save()}
          aria-label={t('llm_context_save')}
        >
          <CheckIcon size="1em" />
        </Button>
        <Button
          type="button"
          variant="ghost"
          size="icon-xs"
          disabled={saving}
          onClick={cancel}
          aria-label={t('llm_context_cancel')}
        >
          <XIcon size="1em" />
        </Button>
      </div>
    );
  }

  const value = formatTokenCount(model.contextLength) ?? '—';
  if (!editable) {
    return (
      <div className="text-xs tabular-nums text-muted-foreground">
        <span className="mr-1 md:hidden">{t('llm_col_context')}</span>
        {value}
      </div>
    );
  }

  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <Button
            type="button"
            variant="outline"
            size="sm"
            disabled={busy}
            onClick={() => setEditing(true)}
            aria-label={t('llm_context_edit', { model: model.label })}
            className="justify-start px-2 tabular-nums"
          />
        }
      >
        <span className="mr-1 md:hidden">{t('llm_col_context')}</span>
        <span>{value}</span>
        <PencilIcon size="1em" data-icon="inline-end" />
      </TooltipTrigger>
      <TooltipContent>{t('llm_context_edit_hint')}</TooltipContent>
    </Tooltip>
  );
}

/** A clickable column header that toggles sort direction and shows the active arrow. */
function SortHeader({
  column,
  label,
  sort,
  onSort,
  align = 'left',
}: {
  column: SortColumn;
  label: string;
  sort: SortState;
  onSort: (column: SortColumn) => void;
  align?: 'left' | 'right';
}) {
  const active = sort.column === column;
  const Icon = !active ? ChevronsUpDownIcon : sort.direction === 'asc' ? ChevronUpIcon : ChevronDownIcon;
  return (
    <button
      type="button"
      onClick={() => onSort(column)}
      aria-sort={active ? (sort.direction === 'asc' ? 'ascending' : 'descending') : 'none'}
      className={cn(
        'group flex items-center gap-1 uppercase tracking-wide outline-hidden transition-colors hover:text-foreground focus-visible:text-foreground',
        align === 'right' && 'justify-end',
      )}
    >
      <span>{label}</span>
      <Icon className={cn('size-3 shrink-0', active ? 'text-foreground' : 'text-muted-foreground/40 group-hover:text-muted-foreground')} />
    </button>
  );
}

function ModelTable({
  provider,
  catalog,
  catalogLoaded,
  discovering,
  busyModel,
  onAddModel,
  onHideAll,
  onSetModelVisible,
  onSetModelContext,
  onEditModelCapabilities,
}: {
  provider: LlmProvider;
  catalog: DiscoveredLlmModel[];
  catalogLoaded: boolean;
  discovering: boolean;
  busyModel: boolean;
  onAddModel: (name: string) => void;
  onHideAll: () => Promise<unknown> | void;
  onSetModelVisible: (model: UnifiedModel, visible: boolean) => Promise<unknown> | void;
  onSetModelContext: (model: UnifiedModel, contextLength: number) => Promise<unknown> | void;
  onEditModelCapabilities: (model: UnifiedModel) => void;
}) {
  const { t } = useTranslation('settings');
  const [filter, setFilter] = useState<ModelFilter>('all');
  const [query, setQuery] = useState('');
  const [sort, setSort] = useState<SortState>({ column: 'model', direction: 'asc' });
  // Optimistic visibility so a toggled switch moves instantly, before the server round-trips.
  const [pending, setPending] = useState<Record<string, boolean>>({});

  // One row per model: every model the provider exposes (catalog) merged with
  // anything already in the registry. "Visible" simply means it has been added.
  const models = useMemo<UnifiedModel[]>(() => {
    const byName = new Map<string, UnifiedModel>();
    for (const model of provider.models) {
      const name = model.model_name || model.llm_id || '';
      if (!name) continue;
      byName.set(name, {
        key: name,
        label: modelLabel(model),
        modelName: name,
        contextLength: model.context_length ?? null,
        pricing: model.pricing ?? null,
        registryModel: model,
        supportsReasoning: model.supports_reasoning === true,
        reasoningLevels: Array.isArray(model.reasoning_levels) ? model.reasoning_levels.filter((l) => typeof l === 'string' && l) : null,
        supportsVisual: model.supports_image_input === true,
        supportsMultipleSystemMessages: model.supports_multiple_system_messages !== false,
        // In the registry == shown in the picker.
        visible: true,
      });
    }
    for (const model of catalog) {
      if (!model.model_name || byName.has(model.model_name)) continue;
      byName.set(model.model_name, {
        key: model.model_name,
        label: model.display_name || model.model_name,
        modelName: model.model_name,
        contextLength: model.context_length ?? null,
        pricing: model.pricing ?? null,
        registryModel: null,
        // Catalog rows are not added yet; reasoning starts off until configured.
        supportsReasoning: false,
        reasoningLevels: null,
        supportsVisual: false,
        supportsMultipleSystemMessages: true,
        visible: false,
      });
    }
    return [...byName.values()].sort((a, b) =>
      a.label.localeCompare(b.label, undefined, { sensitivity: 'base' }),
    );
  }, [provider.models, catalog]);

  // Drop optimistic entries once the server agrees with them, and prune entries
  // for models that no longer exist (deleted and gone from the catalog too).
  useEffect(() => {
    setPending((current) => {
      if (Object.keys(current).length === 0) return current;
      const byKey = new Map(models.map((model) => [model.key, model] as const));
      let changed = false;
      const next = { ...current };
      for (const key of Object.keys(next)) {
        const model = byKey.get(key);
        if (!model || model.visible === next[key]) {
          delete next[key];
          changed = true;
        }
      }
      return changed ? next : current;
    });
  }, [models]);

  const view = useMemo(
    () => models.map((model) => ({ ...model, visible: pending[model.key] ?? model.visible })),
    [models, pending],
  );

  const counts = useMemo(() => {
    const visible = view.filter((model) => model.visible).length;
    return { all: view.length, visible, hidden: view.length - visible };
  }, [view]);

  const rows = useMemo(() => {
    const needle = query.trim().toLowerCase();
    const filtered = view.filter((model) => {
      if (filter === 'visible' && !model.visible) return false;
      if (filter === 'hidden' && model.visible) return false;
      if (needle && !model.label.toLowerCase().includes(needle) && !model.modelName.toLowerCase().includes(needle)) {
        return false;
      }
      return true;
    });
    const dir = sort.direction === 'asc' ? 1 : -1;
    const byLabel = (a: UnifiedModel, b: UnifiedModel) =>
      a.label.localeCompare(b.label, undefined, { sensitivity: 'base' });
    const num = (value: number | null | undefined) =>
      typeof value === 'number' && Number.isFinite(value) ? value : null;
    // Returns the column comparison, or null to fall through to the label tie-breaker.
    // Missing numeric values always sort last, regardless of direction.
    const byColumn = (a: UnifiedModel, b: UnifiedModel): number | null => {
      if (sort.column === 'visibility') {
        return a.visible === b.visible ? null : (a.visible ? -1 : 1) * dir;
      }
      if (sort.column === 'model') return byLabel(a, b) * dir;
      const pick = (model: UnifiedModel) =>
        sort.column === 'input'
          ? num(model.pricing?.input_per_mtok)
          : sort.column === 'output'
            ? num(model.pricing?.output_per_mtok)
            : num(model.contextLength);
      const av = pick(a);
      const bv = pick(b);
      if (av === null && bv === null) return null;
      if (av === null) return 1;
      if (bv === null) return -1;
      return av === bv ? null : (av - bv) * dir;
    };
    return [...filtered].sort((a, b) => byColumn(a, b) ?? byLabel(a, b));
  }, [view, filter, query, sort]);

  const trimmedQuery = query.trim();
  // Allow adding a not-yet-listed model by typing its exact id (the old "add by ID").
  const canAddQuery =
    !provider.readonly && trimmedQuery.length > 0 && !view.some((model) => model.modelName === trimmedQuery);

  const clearPending = (keys: string[]) =>
    setPending((current) => {
      const next = { ...current };
      for (const key of keys) delete next[key];
      return next;
    });

  const handleToggle = (model: UnifiedModel, value: boolean) => {
    setPending((current) => ({ ...current, [model.key]: value }));
    // Roll back the optimistic switch if the server rejected the change.
    Promise.resolve(onSetModelVisible(model, value)).catch(() => clearPending([model.key]));
  };

  const handleSort = (column: SortColumn) =>
    setSort((current) =>
      current.column === column
        ? { column, direction: current.direction === 'asc' ? 'desc' : 'asc' }
        : { column, direction: column === 'model' ? 'asc' : 'desc' },
    );

  const hideAll = () => {
    // Optimistically flip every visible switch; the parent removes them in one
    // bulk request. Roll back if it fails so the switches reflect server truth.
    const keys = view.filter((model) => model.visible).map((model) => model.key);
    setPending((current) => {
      const next = { ...current };
      for (const key of keys) next[key] = false;
      return next;
    });
    Promise.resolve(onHideAll()).catch(() => clearPending(keys));
  };

  if (models.length === 0) {
    if (discovering && !catalogLoaded) {
      return (
        <div className="space-y-2 px-4 py-4">
          {[0, 1, 2].map((i) => (
            <Skeleton key={i} className="h-9 rounded-md" />
          ))}
        </div>
      );
    }
    return <div className="px-4 py-8 text-center text-sm text-muted-foreground">{t('llm_no_models')}</div>;
  }

  return (
    <div>
      <div className="flex flex-wrap items-center gap-3 border-b border-border/50 px-4 py-2.5">
        <div className="relative min-w-48 flex-1">
          <SearchIcon className="pointer-events-none absolute left-2.5 top-1/2 size-3.5 -translate-y-1/2 text-muted-foreground" />
          <Input
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === 'Enter' && canAddQuery) {
                event.preventDefault();
                onAddModel(trimmedQuery);
                setQuery('');
              }
            }}
            placeholder={t('llm_search_placeholder')}
            className="h-8 pl-8"
          />
        </div>
        <SegmentedControl<ModelFilter>
          value={filter}
          onValueChange={setFilter}
          ariaLabel={t('llm_col_visibility')}
          options={[
            { value: 'all', label: `${t('llm_filter_all')} (${counts.all})` },
            { value: 'visible', label: `${t('llm_visible')} (${counts.visible})` },
            { value: 'hidden', label: `${t('llm_hidden')} (${counts.hidden})` },
          ]}
        />
        {!provider.readonly && (
          <Button
            variant="outline"
            size="sm"
            className="gap-1.5"
            onClick={hideAll}
            disabled={counts.visible === 0}
          >
            <EyeOffIcon className="size-3.5" />
            {t('llm_hide_all')}
          </Button>
        )}
      </div>
      <div className="hidden grid-cols-[minmax(150px,1.3fr)_84px_84px_144px_112px] gap-3 border-b border-border/50 px-4 py-2 text-xs font-medium text-muted-foreground md:grid">
        <SortHeader column="model" label={t('llm_col_model')} sort={sort} onSort={handleSort} />
        <SortHeader column="input" label={t('llm_col_input')} sort={sort} onSort={handleSort} />
        <SortHeader column="output" label={t('llm_col_output')} sort={sort} onSort={handleSort} />
        <SortHeader column="context" label={t('llm_col_context')} sort={sort} onSort={handleSort} />
        <SortHeader column="visibility" label={t('llm_col_visibility')} sort={sort} onSort={handleSort} align="right" />
      </div>
      {rows.length === 0 ? (
        <div className="flex flex-col items-center gap-3 px-4 py-8 text-center text-sm text-muted-foreground">
          <span>{t('llm_no_models_filter')}</span>
          {canAddQuery && (
            <Button
              variant="outline"
              size="sm"
              className="gap-1.5"
              disabled={busyModel}
              onClick={() => {
                onAddModel(trimmedQuery);
                setQuery('');
              }}
            >
              <PlusIcon className="size-3.5" />
              {t('llm_add_named', { name: trimmedQuery })}
            </Button>
          )}
        </div>
      ) : (
        <div className="max-h-128 divide-y divide-border/40 overflow-y-auto">
          {rows.map((model) => (
            <div
              key={model.key}
              className="grid gap-2 px-4 py-2.5 text-sm transition-colors hover:bg-hover md:grid-cols-[minmax(150px,1.3fr)_84px_84px_144px_112px] md:items-center md:gap-3"
            >
              <div className="min-w-0">
                <div className={cn('truncate font-medium', !model.visible && 'text-muted-foreground')}>
                  {model.label}
                </div>
                {model.label !== model.modelName && (
                  <div className="mt-0.5 truncate font-mono text-xs text-muted-foreground">{model.modelName}</div>
                )}
              </div>
              <PriceCell
                mobileLabel={t('llm_price_in')}
                value={model.pricing?.input_per_mtok}
                source={model.pricing?.source}
              />
              <PriceCell
                mobileLabel={t('llm_price_out')}
                value={model.pricing?.output_per_mtok}
                source={model.pricing?.source}
              />
              <ContextLengthCell
                model={model}
                editable={!provider.readonly && model.registryModel != null}
                busy={busyModel}
                onSave={(contextLength) => onSetModelContext(model, contextLength)}
              />
              <div className="flex items-center justify-end gap-2">
                {provider.readonly ? (
                  <span className="text-xs text-muted-foreground">{t('llm_always_visible')}</span>
                ) : (
                  <>
                    {model.registryModel && (
                      <IconAction
                        label={t('llm_capabilities_edit', { model: model.label })}
                        onClick={() => onEditModelCapabilities(model)}
                        disabled={busyModel}
                      >
                        <SlidersHorizontalIcon size="1em"
                          className={cn(
                            (model.supportsReasoning ||
                              model.supportsVisual ||
                              !model.supportsMultipleSystemMessages) &&
                              'text-primary',
                          )}
                        />
                      </IconAction>
                    )}
                    <Switch
                      checked={model.visible}
                      onCheckedChange={(value) => handleToggle(model, value)}
                      aria-label={model.visible ? t('llm_hide_model') : t('llm_show_model')}
                    />
                    <span
                      className={cn(
                        'w-12 text-xs',
                        model.visible ? 'font-medium text-foreground' : 'text-muted-foreground',
                      )}
                    >
                      {model.visible ? t('llm_visible') : t('llm_hidden')}
                    </span>
                  </>
                )}
              </div>
            </div>
          ))}
        </div>
      )}
      <div className="flex flex-col gap-1 border-t border-border/50 px-4 py-2 text-xs leading-snug text-muted-foreground">
        <span>{t('llm_price_disclaimer')}</span>
        {!provider.readonly && <span>{t('llm_context_override_help')}</span>}
      </div>
    </div>
  );
}
