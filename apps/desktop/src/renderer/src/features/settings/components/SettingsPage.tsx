import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useNavigate } from '@tanstack/react-router';
import { useAnalytics } from '@/lib/analytics';
import {
  ArchiveIcon,
  BookOpenIcon,
  BotIcon,
  BrainIcon,
  CheckIcon,
  CodeIcon,
  DownloadIcon,
  FlaskConicalIcon,
  GitPullRequestIcon,
  HardDriveIcon,
  KeyboardIcon,
  LoaderIcon,
  MonitorIcon,
  PaletteIcon,
  PawPrintIcon,
  RefreshCwIcon,
  ScrollTextIcon,
  SearchIcon,
  ServerIcon,
  Settings2Icon,
  SlidersHorizontalIcon,
  SquareTerminalIcon,
  Undo2Icon,
  UserRoundIcon,
  XIcon,
} from 'lucide-react';
import { Button } from '@/ui/button';
import { Alert, AlertDescription } from '@/ui/alert';
import { Input } from '@/ui/input';
import { Switch } from '@/ui/switch';
import { DesktopPetSettings } from '@/features/desktop-pet/DesktopPetSettings';
import { PageHeader } from '@/ui/page-header';
import { Select, SelectContent, SelectGroup, SelectItem, SelectTrigger, SelectValue } from '@/ui/select';
import { StatusBadge, type StatusTone } from '@/ui/status';
import { cn } from '@/lib/utils';
import { queryKeys } from '@/lib/query-keys';
import {
  getElectronAPI,
  type ClientInstallation,
  type ClientInstallationId,
  type ClientInstallationStatus,
} from '@/lib/rpc';
import {
  defaultsManager,
  useDefaults,
} from '@/features/settings/lib/defaults-store';
import { isLlmIdInRegistry, useStoreLlms } from '@/features/chat/hooks/use-llm-registry';
import {
  ACTION_LABEL_KEYS,
  bindingsEqual,
  captureBinding,
  DEFAULT_SHORTCUTS,
  shortcutsManager,
  useShortcuts,
  type ActionId,
} from '@/features/settings/lib/shortcuts-store';
import { BindingKeys } from '@/features/settings/components/ShortcutKeys';
import {
  terminalSettingsManager,
  useTerminalSettings,
  type TerminalCursorStyle,
} from '@/features/terminal/lib/terminal-settings';
import { useRendererPreferencesStore } from '@/state/preferences-store';
import { useSuggestNextPrompt } from '@/features/settings/lib/transcript-preferences';
import { AutoModeQuestionSettings } from '@/features/settings/components/AutoModeQuestionSettings';
import { ContextCompactionSettings } from '@/features/settings/components/ContextCompactionSettings';
import { GoalModeSettings } from '@/features/settings/components/GoalModeSettings';
import { ModelFallbackSettings } from '@/features/settings/components/ModelFallbackSettings';
import { GatewayCompressionSettings } from '@/features/settings/components/GatewayCompressionSettings';
import { LlmProvidersSection } from '@/features/settings/components/LlmProvidersSection';
import { CustomizationSection } from '@/features/settings/components/CustomizationSection';
import { AppearanceThemeSection } from '@/features/settings/components/theme/AppearanceThemeSection';
import { InterfaceSettings, TypographySettings } from '@/features/settings/components/appearance-settings';
import {
  SettingResetButton,
  SettingsRow,
  SettingsSearchTargetProvider,
  SettingsSection as SettingsGroupSection,
} from '@/features/settings/components/settings-layout';
import { revealSettingsTarget, settingElementId } from '@/features/settings/lib/settings-search-target';
import { SETTINGS_SEARCH_ITEMS, searchSettings, type SettingsSearchResult } from '@/features/settings/lib/settings-search';
import { Kbd } from '@/ui/kbd';
import { RecycleBinSection } from '@/features/settings/components/RecycleBinSection';
import { MemorySettingsSection } from '@/features/settings/components/MemorySettingsSection';
import { GitlabSettingsSection } from '@/features/settings/components/GitlabSettingsSection';
import { PetShortcutField, usePetShortcut } from '@/features/settings/components/PetShortcutSettings';
import { ProfileSettingsSection } from '@/features/profile/components/ProfilePage';
import {
  SettingsInlineMessage,
  type SettingsActionMessage,
} from '@/features/settings/components/settings-primitives';
import { RuntimeManagerSection } from '@/features/settings/components/runtime/RuntimeManagerSection';
import { RemoteRuntimeManagerSection } from '@/features/settings/components/runtime/RemoteRuntimeManagerSection';
import { LogsSection, type LogsTarget } from '@/features/settings/components/runtime/LogsSection';
import { StorageSection } from '@/features/settings/components/runtime/StorageSection';
import { useCustomLlmProvidersSupported } from '@/providers/host-state-provider';
import { useExperimentalFeature, useRuntimeUrl } from '@/providers/host-state-provider';
import { useActiveSpace } from '@/providers/space-provider';
import { SpaceContentBoundary } from '@/features/spaces/components/SpaceContentBoundary';
import { useSpaceActionOwner } from '@/features/spaces/use-space-action-owner';
import type { SpaceSummary } from '@shared/space-types';
import { synchronizeManagerFeature } from '@/features/manager/api';
import { useConfirmDialog } from '@/ui/confirm-dialog';
import { runtimeJson } from 'zod-runtime-bindings/api';
import { EXPERIMENTAL_FEATURE_SETTINGS } from '@/features/settings/lib/experimental-features';
import { AgentsSettingsSection } from './AgentsSettingsSection';
import { DEFAULT_GHOST_MODE_SHORTCUT } from '@shared/ghost-mode-types';
import type { SettingsSection } from '@shared/settings-sections';
import { settle } from '@/lib/settle';
// The section ids live in shared/, where the app menu's Settings menu reads them.
export { isSettingsSection, type SettingsSection } from '@shared/settings-sections';
const CLIENT_INSTALLATIONS_QUERY_KEY = ['settings', 'client-installations'] as const;
const CLIENT_INSTALLATION_IDS: ClientInstallationId[] = ['zod-cli', 'vscode-extension'];
type ChatRecoveryStatus = {
  in_sync: boolean;
  filesystem_chat_count: number;
  database_chat_count: number;
  filesystem_segment_count: number;
  database_segment_count: number;
  missing_chat_count: number;
  missing_segment_count: number;
  database_only_chat_count: number;
  database_only_segment_count: number;
  conflicting_chat_count: number;
  unregistered_workspace_chat_count: number;
};

type ChatRecoveryResult = {
  recovered_workspace_count: number;
  recovered_chat_count: number;
  recovered_segment_count: number;
  skipped_chat_count: number;
  skipped_chats: Array<{
    workspace_id: string;
    chat_id: string;
    reason: string;
    detail: string;
  }>;
  backup_created: boolean;
  status: ChatRecoveryStatus;
};

export function SettingsPage({ initialSection = 'customization' }: { initialSection?: SettingsSection }) {
  const { t } = useTranslation('settings');
  const navigate = useNavigate();
  const customLlmProvidersSupported = useCustomLlmProvidersSupported();
  const {
    activeSpace,
    spaces,
    runtimeUrl: selectedRuntimeUrl,
    activatingSpaceId,
    connectSpace,
  } = useActiveSpace();
  const localSpaceName = spaces.find((space) => space.kind === 'local')?.name
    ?? t('sidebar:space_local_default_name');
  const [section, setSection] = useState<SettingsSection>(initialSection);
  const acpAgentsEnabled = useExperimentalFeature('acp_harnesses');

  // One flat list, as T3 Code's settings nav is: what you set up for yourself
  // first, then integrations, then the machine and system pages.
  const navItems = useMemo(
    () => [
      { id: 'account' as SettingsSection, label: t('account'), icon: UserRoundIcon },
      { id: 'customization' as SettingsSection, label: t('customization'), icon: SlidersHorizontalIcon },
      { id: 'appearance' as SettingsSection, label: t('appearance'), icon: PaletteIcon },
      { id: 'llms' as SettingsSection, label: t('llm_settings'), icon: BrainIcon },
      ...(acpAgentsEnabled ? [{ id: 'agents' as SettingsSection, label: t('agents_title'), icon: BotIcon }] : []),
      { id: 'memory' as SettingsSection, label: t('memory'), icon: BookOpenIcon },
      { id: 'shortcuts' as SettingsSection, label: t('shortcuts'), icon: KeyboardIcon },
      { id: 'terminal' as SettingsSection, label: t('terminal'), icon: SquareTerminalIcon },
      { id: 'pet' as SettingsSection, label: t('pet_settings'), icon: PawPrintIcon },
      { id: 'integrations' as SettingsSection, label: t('mr_hub_settings'), icon: GitPullRequestIcon },
      { id: 'runtime-manager' as SettingsSection, label: t('runtime_manager'), icon: ServerIcon },
      { id: 'storage' as SettingsSection, label: t('storage_title'), icon: HardDriveIcon },
      { id: 'logs' as SettingsSection, label: t('logs_title'), icon: ScrollTextIcon },
      { id: 'recycle-bin' as SettingsSection, label: t('recycle_bin'), icon: ArchiveIcon },
      ...(EXPERIMENTAL_FEATURE_SETTINGS.length > 0
        ? [{ id: 'experimental' as SettingsSection, label: t('experimental'), icon: FlaskConicalIcon }]
        : []),
      { id: 'advanced' as SettingsSection, label: t('advanced'), icon: Settings2Icon },
    ],
    [t, acpAgentsEnabled],
  );
  const sectionLabel = useCallback(
    (id: SettingsSection) => navItems.find((item) => item.id === id)?.label ?? t('title'),
    [navItems, t],
  );
  const sectionIcon = (id: SettingsSection) => navItems.find((item) => item.id === id)?.icon ?? Settings2Icon;

  const remoteSpace = activeSpace.kind === 'ssh' ? activeSpace : null;
  const connectingActiveSpace = activatingSpaceId === activeSpace.id
    || activeSpace.status === 'connecting';
  const reconnectActiveSpace = useCallback(
    () => connectSpace(activeSpace.id),
    [connectSpace, activeSpace.id],
  );

  useEffect(() => {
    setSection(initialSection);
  }, [initialSection]);

  const selectSection = useCallback((nextSection: SettingsSection) => {
    setSection(nextSection);
    navigate({
      to: '/settings',
      search: { section: nextSection },
      replace: true,
    });
  }, [navigate]);

  // Settings search (T3 Code): typing swaps the nav for the matching settings;
  // choosing one opens its page and the row there reveals itself.
  const [navQuery, setNavQuery] = useState('');
  const [activeResult, setActiveResult] = useState(0);
  const searchInputRef = useRef<HTMLInputElement>(null);
  const searchItems = useMemo(
    () => SETTINGS_SEARCH_ITEMS.filter((item) => !item.customLlmProvidersOnly || customLlmProvidersSupported),
    [customLlmProvidersSupported],
  );
  const results = useMemo(
    () => searchSettings(navQuery, searchItems, (key) => t(key as never), sectionLabel),
    [navQuery, searchItems, sectionLabel, t],
  );
  const searching = navQuery.trim().length > 0;
  const activeIndex = Math.min(activeResult, Math.max(results.length - 1, 0));
  const [searchTarget, setSearchTarget] = useState<string | null>(null);
  const clearSearchTarget = useCallback(() => setSearchTarget(null), []);
  const searchTargetContext = useMemo(
    () => ({ targetId: searchTarget, onTargetHandled: clearSearchTarget }),
    [searchTarget, clearSearchTarget],
  );

  // A target without its own reveal hook (or one slow to render) is found here.
  useEffect(() => {
    if (!searchTarget) return;
    const started = Date.now();
    const timer = window.setInterval(() => {
      const target = document.getElementById(settingElementId(searchTarget));
      if (target) {
        revealSettingsTarget(target);
        setSearchTarget(null);
      } else if (Date.now() - started > 4000) {
        setSearchTarget(null);
      }
    }, 120);
    return () => window.clearInterval(timer);
  }, [searchTarget]);

  // "/" and Cmd/Ctrl+F jump to the search box, as in T3 Code.
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.isComposing) return;
      const find = event.key.toLowerCase() === 'f' && (event.metaKey || event.ctrlKey) && !event.altKey && !event.shiftKey;
      const slash = event.key === '/' && !event.metaKey && !event.ctrlKey && !event.altKey;
      if (!find && !slash) return;
      const target = event.target;
      if (target instanceof HTMLElement && (
        (slash && (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.isContentEditable))
        || target.closest('[role="dialog"], [data-shortcut-capture]')
      )) return;
      event.preventDefault();
      searchInputRef.current?.focus();
      searchInputRef.current?.select();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, []);

  const currentLabel = navItems.find((item) => item.id === section)?.label;
  const mainRef = useRef<HTMLElement>(null);

  const [logsTarget, setLogsTarget] = useState<LogsTarget | null>(null);
  const openLogs = useCallback((target: LogsTarget) => {
    setLogsTarget(target);
    selectSection('logs');
  }, [selectSection]);

  const openSection = (next: SettingsSection) => {
    // Logs opened from the nav start on the desktop log, not a runtime picked earlier.
    setLogsTarget(null);
    selectSection(next);
    mainRef.current?.scrollTo({ top: 0 });
  };
  const chooseResult = (result: SettingsSearchResult) => {
    setNavQuery('');
    setActiveResult(0);
    openSection(result.item.section);
    if (result.item.target !== false) setSearchTarget(result.item.id);
  };

  return (
    <div className="flex h-full min-h-0 bg-background">
      {/* T3 Code's settings nav: the sidebar's own surface from the top of the
          window down, quiet icons, the current page on the sidebar's active row.
          Its top bar names Settings and is the window's drag region there. */}
      {/* The page's own surface, not the theme's sidebar colour: Settings is one
          neutral page, its navigation set off by the divider alone. */}
      <aside data-app-sidebar className="flex w-56 shrink-0 flex-col border-r border-sidebar-border/45 bg-transparent text-sidebar-foreground">
        <PageHeader title={t('title')} className="bg-transparent" />
        <div className="flex min-h-0 flex-1 flex-col gap-2 pt-1 pb-3">
        <div className="px-2">
          <div className="flex h-8 items-center gap-2 rounded-md px-2 text-sm text-sidebar-muted-foreground transition-colors focus-within:bg-sidebar-row-hover hover:bg-sidebar-row-hover">
            <SearchIcon aria-hidden className="size-4 shrink-0 text-sidebar-muted-foreground/80" />
            <input
              ref={searchInputRef}
              type="search"
              value={navQuery}
              onChange={(event) => {
                setNavQuery(event.target.value);
                setActiveResult(0);
              }}
              onKeyDown={(event) => {
                if (event.key === 'Escape' && searching) {
                  event.preventDefault();
                  event.stopPropagation();
                  setNavQuery('');
                  return;
                }
                if (!results.length) return;
                if (event.key === 'ArrowDown') {
                  event.preventDefault();
                  setActiveResult((activeIndex + 1) % results.length);
                } else if (event.key === 'ArrowUp') {
                  event.preventDefault();
                  setActiveResult((activeIndex - 1 + results.length) % results.length);
                } else if (event.key === 'Enter') {
                  event.preventDefault();
                  chooseResult(results[activeIndex]);
                }
              }}
              placeholder={t('settings_search')}
              aria-label={t('settings_search')}
              role="combobox"
              aria-autocomplete="list"
              aria-expanded={searching && results.length > 0}
              aria-controls={searching && results.length > 0 ? 'settings-search-results' : undefined}
              aria-activedescendant={searching && results[activeIndex] ? `settings-search-result-${results[activeIndex].item.id}` : undefined}
              data-settings-search
              className="h-full min-w-0 flex-1 bg-transparent text-sm text-sidebar-foreground outline-none placeholder:text-sidebar-muted-foreground [&::-webkit-search-cancel-button]:hidden"
            />
            {searching ? (
              <button
                type="button"
                aria-label={t('settings_search_clear')}
                className="flex size-5 shrink-0 items-center justify-center rounded text-sidebar-muted-foreground hover:bg-sidebar-row-active hover:text-sidebar-foreground"
                onClick={() => {
                  setNavQuery('');
                  searchInputRef.current?.focus();
                }}
              >
                <XIcon className="size-3" aria-hidden />
              </button>
            ) : (
              <Kbd className="shrink-0">/</Kbd>
            )}
          </div>
        </div>
        {searching ? (
          results.length === 0 ? (
            <p role="status" className="px-4 py-6 text-center text-xs text-sidebar-muted-foreground" data-settings-search-empty>
              {t('settings_search_empty')}
            </p>
          ) : (
            <div
              id="settings-search-results"
              role="listbox"
              aria-label={t('settings_search_results')}
              className="flex flex-col gap-0.5 overflow-y-auto px-2"
            >
              {results.map((result, index) => {
                const Icon = sectionIcon(result.item.section);
                const active = index === activeIndex;
                return (
                  <button
                    key={result.item.id}
                    id={`settings-search-result-${result.item.id}`}
                    type="button"
                    role="option"
                    aria-selected={active}
                    tabIndex={-1}
                    onMouseMove={() => setActiveResult(index)}
                    onClick={() => chooseResult(result)}
                    className={cn(
                      'flex min-h-10 items-start gap-2 rounded-md px-2 py-1.5 text-left transition-colors',
                      active ? 'bg-sidebar-row-active' : 'hover:bg-sidebar-row-hover',
                    )}
                  >
                    <Icon className="mt-0.5 size-3.5 shrink-0 text-sidebar-muted-foreground/60" />
                    <span className="min-w-0 flex-1">
                      <span className="block truncate text-sm font-medium text-sidebar-foreground">{result.title}</span>
                      <span className="block truncate text-2xs text-sidebar-muted-foreground/75">{result.sectionLabel}</span>
                    </span>
                  </button>
                );
              })}
            </div>
          )
        ) : (
          <nav aria-label={t('title')} className="flex flex-col gap-0.5 overflow-y-auto px-2">
            {navItems.map((item) => {
              const Icon = item.icon;
              const active = section === item.id;
              return (
                <button
                  key={item.id}
                  type="button"
                  onClick={() => openSection(item.id)}
                  aria-current={active ? 'page' : undefined}
                  className={cn(
                    'flex h-8 items-center gap-2 rounded-md px-2 text-left text-sm transition-colors',
                    active
                      ? 'bg-sidebar-row-active font-medium text-sidebar-foreground'
                      : 'text-sidebar-foreground/80 hover:bg-sidebar-row-hover hover:text-sidebar-foreground',
                  )}
                >
                  <Icon className="size-3.5 shrink-0 text-sidebar-muted-foreground/60" />
                  <span className="truncate">{item.label}</span>
                </button>
              );
            })}
          </nav>
        )}
        </div>
      </aside>

      {/* The page, under a bar of its own colour that names it. */}
      <div className="flex min-w-0 flex-1 flex-col">
      <header className="drag flex h-10 shrink-0 items-center px-6">
        <h2 className="truncate text-sm font-medium text-foreground">{currentLabel ?? t('title')}</h2>
      </header>
      <main ref={mainRef} className="min-h-0 min-w-0 flex-1 overflow-y-auto" data-settings-page-scroll>
        <div className={cn(
          // T3 Code's readable column, centred; the log viewer fills the window
          // and scrolls inside itself, and provider tables take the width.
          'mx-auto w-full px-6 pt-6 pb-12',
          section === 'logs'
            ? 'flex h-full min-h-0 max-w-none flex-col pb-6'
            : section === 'llms' && customLlmProvidersSupported
              ? 'max-w-5xl'
              : 'max-w-4xl',
        )}>
          {/* Logs read this computer, whichever Space is active; Storage follows the Space's runtime. */}
          <SettingsSearchTargetProvider value={searchTargetContext}>
          <SpaceContentBoundary bypass={['account', 'terminal', 'shortcuts', 'installations', 'experimental', 'logs'].includes(section)}>
          {section === 'account' && <ProfileSettingsSection />}
          {section === 'appearance' && <AppearanceSection />}
          {section === 'pet' && <PetSection />}
          {section === 'customization' && (
            <div className="flex flex-col gap-8">
              <CustomizationSection runtimeUrl={selectedRuntimeUrl} />
              <SettingsGroupSection title={t('chat_and_notifications')}>
                <NextPromptSetting />
                <NotificationsSection />
              </SettingsGroupSection>
            </div>
          )}
          {section === 'memory' && (
            <MemorySettingsSection runtimeUrl={selectedRuntimeUrl} />
          )}
          {section === 'llms' && (
            <div className="flex flex-col gap-8">
              <SettingsGroupSection title={t('chat_defaults')}>
                <DefaultLlmSection />
                <DefaultPermissionModeSection />
              </SettingsGroupSection>
              {selectedRuntimeUrl ? (
                <>
                  <AutoModeQuestionSettings key={`questions-${selectedRuntimeUrl}`} runtimeUrl={selectedRuntimeUrl} />
                  <ModelFallbackSettings key={selectedRuntimeUrl} runtimeUrl={selectedRuntimeUrl} />
                  <ContextCompactionSettings key={`compaction-${selectedRuntimeUrl}`} runtimeUrl={selectedRuntimeUrl} />
                  <GoalModeSettings key={`goal-mode-${selectedRuntimeUrl}`} runtimeUrl={selectedRuntimeUrl} />
                </>
              ) : (
                <RuntimeTargetUnavailable
                  title={t('automatic_model_fallback')}
                  description={t('automatic_model_fallback_desc')}
                  space={remoteSpace}
                />
              )}
              {customLlmProvidersSupported && (
                <>
                  {selectedRuntimeUrl ? (
                    <LlmProvidersSection
                      runtimeUrl={selectedRuntimeUrl}
                      reconnecting={connectingActiveSpace}
                      onReconnect={remoteSpace ? async () => { await reconnectActiveSpace(); } : undefined}
                    />
                  ) : (
                    <RuntimeTargetUnavailable
                      title={t('llm_providers')}
                      description={t('llm_providers_desc')}
                      space={remoteSpace}
                    />
                  )}
                </>
              )}
            </div>
          )}

          {section === 'integrations' && (
            <GitlabSettingsSection runtimeUrl={selectedRuntimeUrl} />
          )}
          {section === 'terminal' && <TerminalSection />}
          {section === 'shortcuts' && <ShortcutsSection />}
          {section === 'recycle-bin' && (activeSpace.kind === 'local'
            ? <RecycleBinSection runtimeUrl={selectedRuntimeUrl} />
            : <Alert role="status"><AlertDescription>{t('recycle_bin_local_only', { name: localSpaceName })}</AlertDescription></Alert>)}
          {section === 'runtime-manager' && (
            activeSpace.kind === 'local' ? (
              <RuntimeManagerSection onOpenLogs={openLogs} />
            ) : remoteSpace ? (
              <RemoteRuntimeManagerSection
                space={remoteSpace}
              />
            ) : null
          )}
          {section === 'logs' && <LogsSection initialTarget={logsTarget} />}
          {section === 'storage' && <StorageSection onOpenRecycleBin={() => selectSection('recycle-bin')} />}
          {section === 'installations' && <InstallationsSection />}
          {section === 'experimental' && <ExperimentalSection />}
          {section === 'agents' && acpAgentsEnabled && <AgentsSettingsSection runtimeUrl={selectedRuntimeUrl} />}
          {section === 'advanced' && <AdvancedSection runtimeUrl={selectedRuntimeUrl} />}
          </SpaceContentBoundary>
          </SettingsSearchTargetProvider>
        </div>
      </main>
      </div>
    </div>
  );
}

// ── Sections ─────────────────────────────────────────────────────────────────

function RuntimeTargetUnavailable({ title, description, space }: {
  title: string;
  description: string;
  space: SpaceSummary | null;
}) {
  const { t } = useTranslation('settings');
  return (
    <SettingsGroupSection title={title} description={description}>
      <p className="px-3 py-3 text-sm text-muted-foreground sm:px-4">
        {space ? t('space_settings_offline', { name: space.name }) : t('runtime_target_local_unavailable')}
      </p>
    </SettingsGroupSection>
  );
}

function AppearanceSection() {
  const { t } = useTranslation('settings');
  return (
    <div className="flex flex-col gap-8">
      <SettingsGroupSection searchId="theme" title={t('theme_heading')} variant="plain" hideTitle>
        <AppearanceThemeSection />
      </SettingsGroupSection>
      <InterfaceSettings />
      <TypographySettings />
    </div>
  );
}

function NextPromptSetting() {
  const { t } = useTranslation('settings');
  const suggestNextPrompt = useSuggestNextPrompt();
  const patchTranscript = useRendererPreferencesStore((state) => state.patchTranscript);

  return (
    <SettingsRow
      searchId="suggest-next-prompt"
      title={t('suggest_next_prompt')}
      description={t('suggest_next_prompt_desc')}
      control={<Switch checked={suggestNextPrompt} onCheckedChange={(checked) => patchTranscript({ suggestNextPrompt: checked })} aria-label={t('suggest_next_prompt')} />}
    />
  );
}

function PetSection() {
  return <DesktopPetSettings />;
}

function SelectRow({
  label,
  description,
  value,
  options,
  onChange,
  searchId,
}: {
  searchId?: string;
  label: string;
  description?: string;
  value: string;
  options: { value: string; label: string }[];
  onChange: (v: string) => void;
}) {
  return (
    <SettingsRow
      searchId={searchId}
      title={label}
      description={description}
      control={(
        <Select value={value} onValueChange={onChange}>
          <SelectTrigger className="h-8 w-full text-sm sm:w-48" aria-label={label}><SelectValue /></SelectTrigger>
          <SelectContent align="end">
            {options.map((option) => <SelectItem key={option.value} value={option.value}>{option.label}</SelectItem>)}
          </SelectContent>
        </Select>
      )}
    />
  );
}

const DEFAULT_LLM_AUTOMATIC_VALUE = '__automatic__';
const DEFAULT_LLM_UNAVAILABLE_VALUE = '__unavailable__';

function DefaultLlmSection() {
  const { t } = useTranslation('settings');
  const defaults = useDefaults();
  const { llms, canUseLlms } = useStoreLlms();
  const selectedDefaultLlmId = isLlmIdInRegistry(llms, defaults.llmId) ? defaults.llmId : '';
  const selectValue = llms.length === 0
    ? DEFAULT_LLM_UNAVAILABLE_VALUE
    : selectedDefaultLlmId || DEFAULT_LLM_AUTOMATIC_VALUE;

  return (
    <SettingsRow
      searchId="default-llm"
      title={t('default_llm')}
      description={t('defaults_desc')}
      control={(
      <Select
        value={selectValue}
        disabled={!canUseLlms || llms.length === 0}
        onValueChange={(value) => {
          if (value === DEFAULT_LLM_UNAVAILABLE_VALUE) return;
          defaultsManager.patch({
            llmId: value === DEFAULT_LLM_AUTOMATIC_VALUE ? null : value,
          });
        }}
      >
        <SelectTrigger className="h-8 w-full text-sm sm:w-56" aria-label={t('default_llm')}>
          <SelectValue />
        </SelectTrigger>
        <SelectContent>
          <SelectGroup>
            {llms.length > 0 ? (
              <>
                <SelectItem value={DEFAULT_LLM_AUTOMATIC_VALUE}>
                  {t('default_llm_auto')}
                </SelectItem>
                {llms.map((llm) => (
                  <SelectItem key={llm.llm_id} value={llm.llm_id}>
                    {llm.display_name || llm.model_name || llm.llm_id}
                  </SelectItem>
                ))}
              </>
            ) : (
              <SelectItem value={DEFAULT_LLM_UNAVAILABLE_VALUE} disabled>
                {t('default_llm_none')}
              </SelectItem>
            )}
          </SelectGroup>
        </SelectContent>
      </Select>
      )}
    />
  );
}

function DefaultPermissionModeSection() {
  const { t } = useTranslation(['settings', 'chat']);
  const defaults = useDefaults();
  const choices = [
    ['edit', 'composer_mode_ask_permission'],
    ['auto', 'composer_mode_auto'],
    ['plan', 'composer_mode_plan'],
    ['dangerous-edit', 'composer_mode_bypass_permission'],
  ] as const;
  // Unset resolves to "Approve for me", so that is what the control has to
  // show. Falling back to the first choice would display Ask Permission to
  // someone whose chats are in fact being auto-approved.
  const selected = choices.find(([mode]) => mode === defaults.mode)?.[0] ?? 'auto';
  return (
    <SettingsRow
      searchId="default-permission-mode"
      title={t('settings:default_permission_mode')}
      description={t('settings:default_permission_mode_desc')}
      control={(
      <Select value={selected} onValueChange={(mode) => defaultsManager.patch({ mode })}>
        <SelectTrigger className="h-8 w-full text-sm sm:w-56" aria-label={t('settings:default_permission_mode')}>
          <SelectValue />
        </SelectTrigger>
        <SelectContent>
          <SelectGroup>
            {choices.map(([mode, label]) => (
              <SelectItem key={mode} value={mode}>{t(`chat:${label}`)}</SelectItem>
            ))}
          </SelectGroup>
        </SelectContent>
      </Select>
      )}
    />
  );
}

function NotificationsSection() {
  const { t } = useTranslation('settings');
  const desktopEnabled = useRendererPreferencesStore(
    (state) => state.notifications.desktopEnabled,
  );
  const patchNotifications = useRendererPreferencesStore(
    (state) => state.patchNotifications,
  );

  return (
    <SettingsRow
      searchId="desktop-notifications"
      title={t('desktop_notifications')}
      description={t('desktop_notifications_desc')}
      control={<Switch checked={desktopEnabled} onCheckedChange={(checked) => patchNotifications({ desktopEnabled: checked })} aria-label={t('desktop_notifications')} />}
    />
  );
}

function TerminalSection() {
  const { t } = useTranslation('settings');
  const settings = useTerminalSettings();

  return (
    <div className="flex flex-col gap-8">
      <SettingsGroupSection
        title={t('session_lifetime')}
        headerAction={(
          <Button variant="ghost" size="xs" className="text-muted-foreground" onClick={() => terminalSettingsManager.reset()}>
            <Undo2Icon data-icon="inline-start" aria-hidden /> {t('reset_terminal')}
          </Button>
        )}
      >
        <SelectRow
          searchId="terminal-session-lifetime"
          label={t('session_lifetime_default')}
          value={settings.sessionLifetime}
          options={[
            { value: 'pane', label: t('session_lifetime_pane') },
            { value: 'workspace', label: t('session_lifetime_workspace') },
          ]}
          onChange={(value) =>
            terminalSettingsManager.patch({
              sessionLifetime: value === 'workspace' ? 'workspace' : 'pane',
            })
          }
        />
      </SettingsGroupSection>

      <SettingsGroupSection title={t('display')}>
        <NumberRow
          searchId="terminal-font-size"
          label={t('font_size')}
          value={settings.fontSize}
          min={10}
          max={24}
          step={1}
          onChange={(fontSize) => terminalSettingsManager.patch({ fontSize })}
        />
        <NumberRow
          searchId="terminal-line-height"
          label={t('line_height')}
          value={settings.lineHeight}
          min={1}
          max={2}
          step={0.05}
          onChange={(lineHeight) => terminalSettingsManager.patch({ lineHeight })}
        />
        <NumberRow
          searchId="terminal-scrollback"
          label={t('scrollback')}
          value={settings.scrollbackLines}
          min={1000}
          max={100000}
          step={1000}
          onChange={(scrollbackLines) => terminalSettingsManager.patch({ scrollbackLines })}
        />
        <SelectRow
          searchId="terminal-cursor-style"
          label={t('cursor_style')}
          value={settings.cursorStyle}
          options={[
            { value: 'bar', label: t('cursor_bar') },
            { value: 'block', label: t('cursor_block') },
            { value: 'underline', label: t('cursor_underline') },
          ]}
          onChange={(value) =>
            terminalSettingsManager.patch({
              cursorStyle: (['bar', 'block', 'underline'].includes(value)
                ? value
                : 'bar') as TerminalCursorStyle,
            })
          }
        />
        <CheckRow
          searchId="terminal-blink-cursor"
          label={t('blink_cursor')}
          checked={settings.cursorBlink}
          onChange={(cursorBlink) => terminalSettingsManager.patch({ cursorBlink })}
        />
      </SettingsGroupSection>

      <SettingsGroupSection title={t('safety')}>
        <CheckRow
          searchId="terminal-confirm-paste"
          label={t('confirm_multi_line_paste')}
          checked={settings.confirmMultiLinePaste}
          onChange={(confirmMultiLinePaste) =>
            terminalSettingsManager.patch({ confirmMultiLinePaste })
          }
        />
        <CheckRow
          searchId="terminal-confirm-kill"
          label={t('confirm_kill_running')}
          checked={settings.confirmKillRunningProcess}
          onChange={(confirmKillRunningProcess) =>
            terminalSettingsManager.patch({ confirmKillRunningProcess })
          }
        />
      </SettingsGroupSection>
    </div>
  );
}

function ShortcutsSection() {
  const { t } = useTranslation('settings');
  const map = useShortcuts();
  const [capturing, setCapturing] = useState<ActionId | null>(null);
  const petShortcut = usePetShortcut();

  const handleCaptureStart = useCallback((id: ActionId) => {
    setCapturing(id);
  }, []);

  const handleCaptureKey = useCallback(
    (e: React.KeyboardEvent) => {
      if (!capturing) return;
      e.preventDefault();
      e.stopPropagation();
      const binding = captureBinding(e.nativeEvent);
      if (!binding) return;
      shortcutsManager.set(capturing, binding);
      setCapturing(null);
    },
    [capturing],
  );

  return (
    <SettingsGroupSection
      title={t('shortcuts_app')}
      description={t('shortcuts_hint')}
      headerAction={(
        <Button
          variant="ghost"
          size="xs"
          className="text-muted-foreground"
          disabled={petShortcut.mutation.isPending}
          onClick={() => {
            shortcutsManager.resetAll();
            petShortcut.mutation.mutate(DEFAULT_GHOST_MODE_SHORTCUT);
          }}
        >
          <Undo2Icon data-icon="inline-start" aria-hidden /> {t('reset_all_shortcuts')}
        </Button>
      )}
    >
      <PetShortcutField shortcut={petShortcut} label={t('shortcut_ghost_mode')} />
      {(Object.keys(ACTION_LABEL_KEYS) as ActionId[]).map((id) => {
        const binding = map[id];
        const isCapturing = capturing === id;
        const isDefault = bindingsEqual(binding, DEFAULT_SHORTCUTS[id]);
        const label = t(ACTION_LABEL_KEYS[id] as never);
        return (
          <SettingsRow
            key={id}
            searchId={`shortcut-${id}`}
            title={label}
            resetAction={isDefault ? null : <SettingResetButton label={label} onClick={() => shortcutsManager.reset(id)} />}
            control={(
              <button
                type="button"
                aria-label={label}
                onClick={() => handleCaptureStart(id)}
                onKeyDown={(e) => {
                  if (isCapturing) {
                    if (e.key === 'Escape') {
                      setCapturing(null);
                      return;
                    }
                    handleCaptureKey(e);
                  }
                }}
                autoFocus={isCapturing}
                // App-wide shortcuts stand aside while a binding is recorded.
                data-shortcut-capture={isCapturing || undefined}
                className={cn(
                  'inline-flex min-h-7 min-w-24 items-center justify-end rounded-md border px-1.5 py-1 text-xs outline-hidden focus-visible:ring-1 focus-visible:ring-ring',
                  isCapturing
                    ? 'border-transparent state-selected text-foreground'
                    : 'border-border/70 hover:bg-hover',
                )}
              >
                {isCapturing ? t('press_keys') : <BindingKeys binding={binding} />}
              </button>
            )}
          />
        );
      })}
    </SettingsGroupSection>
  );
}

function InstallationsSection() {
  const { t } = useTranslation('settings');
  const queryClient = useQueryClient();
  const [busyInstallation, setBusyInstallation] = useState<ClientInstallationId | null>(null);
  const [actionMessage, setActionMessage] = useState<SettingsActionMessage | null>(null);
  const {
    data: installations = [],
    error,
    isFetching,
    isLoading,
    refetch,
  } = useQuery<ClientInstallation[]>({
    queryKey: CLIENT_INSTALLATIONS_QUERY_KEY,
    queryFn: () => getElectronAPI().listClientInstallations(),
    staleTime: 15_000,
  });

  const installationById = new Map(installations.map((installation) => [installation.id, installation]));

  const refreshInstallations = useCallback(async () => {
    setActionMessage(null);
    const result = await refetch();
    if (result.error) {
      setActionMessage({
        ok: false,
        message: messageFromInstallationError(result.error, t),
        at: Date.now(),
      });
      return;
    }
    setActionMessage({ ok: true, message: t('installation_status_refreshed'), at: Date.now() });
  }, [refetch, t]);

  const handleInstall = useCallback(async (id: ClientInstallationId) => {
    setBusyInstallation(id);
    setActionMessage(null);
    const settled = await settle(async () => {
      const result = await getElectronAPI().installClientInstallation(id);
      if (result.installation) {
        queryClient.setQueryData<ClientInstallation[]>(
          CLIENT_INSTALLATIONS_QUERY_KEY,
          (current = []) => {
            const next = current.filter((installation) => installation.id !== result.installation!.id);
            return orderInstallations([...next, result.installation!]);
          },
        );
      }
      await queryClient.invalidateQueries({ queryKey: CLIENT_INSTALLATIONS_QUERY_KEY });
      setActionMessage({
        ok: result.ok,
        message: localizeClientInstallationMessage(result.message, t) ?? result.message,
        at: Date.now(),
      });
    });
    if (!settled.ok) {
      const installError = settled.error;
      setActionMessage({
        ok: false,
        message: messageFromInstallationError(installError, t),
        at: Date.now(),
      });
    }
    setBusyInstallation(null);
  }, [queryClient, t]);

  return (
    <div className="flex flex-col gap-3">
      <SettingsGroupSection
        title={t('clients')}
        description={t('installations_desc')}
        headerAction={(
          <Button
            type="button"
            variant="ghost"
            size="xs"
            className="text-muted-foreground"
            onClick={() => void refreshInstallations()}
            disabled={isFetching || Boolean(busyInstallation)}
          >
            <RefreshCwIcon data-icon="inline-start" aria-hidden className={cn(isFetching && 'animate-spin')} />
            {t('refresh')}
          </Button>
        )}
      >
        {(isLoading || error ? CLIENT_INSTALLATION_IDS : installations.map((item) => item.id)).map((id) => (
          <InstallationRow
            key={id}
            id={id}
            installation={installationById.get(id)}
            loading={isLoading}
            busy={busyInstallation === id}
            onInstall={() => void handleInstall(id)}
          />
        ))}
      </SettingsGroupSection>
      <SettingsInlineMessage message={actionMessage} />
      {error && !isLoading ? (
        <SettingsInlineMessage message={{ ok: false, message: messageFromInstallationError(error, t), at: 0 }} />
      ) : null}
    </div>
  );
}

function AdvancedSection({ runtimeUrl }: { runtimeUrl: string | null }) {
  const { activeSpace } = useActiveSpace();
  const workspaceIdsKey = JSON.stringify([...activeSpace.workspaceIds].sort());
  const actionOwner = useSpaceActionOwner(['chat-recovery', workspaceIdsKey]);
  // Diagnostic results and confirmations are not a retained connection
  // capability. Recheck after any account, machine, project or Runtime change.
  return <AdvancedSectionContent key={`${actionOwner.key}:${actionOwner.enabled}`}
    space={activeSpace} workspaceIdsKey={workspaceIdsKey} actionOwner={actionOwner} runtimeUrl={runtimeUrl} />;
}

function AdvancedSectionContent({ space, workspaceIdsKey, actionOwner, runtimeUrl }: {
  runtimeUrl: string | null;
  space: SpaceSummary;
  workspaceIdsKey: string;
  actionOwner: ReturnType<typeof useSpaceActionOwner>;
}) {
  const { t } = useTranslation('settings');
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const { confirm, confirmDialog } = useConfirmDialog();
  const [recoveryStatus, setRecoveryStatus] = useState<ChatRecoveryStatus | null>(null);
  const [checkingRecovery, setCheckingRecovery] = useState(false);
  const [runningRecovery, setRunningRecovery] = useState(false);
  const [confirmingRecovery, setConfirmingRecovery] = useState(false);
  const [recoveryMessage, setRecoveryMessage] = useState<SettingsActionMessage | null>(null);
  const checking = useRef(false);
  const recovering = useRef(false);
  const { tryCapture, enabled } = actionOwner;

  const recoveryRequest = useCallback(async () => {
    const workspaceIds = new Set<string>(JSON.parse(workspaceIdsKey));
    // Saved navigation identities survive a lost Runtime index. Asking that
    // index for its registered workspaces would omit the ones needing recovery.
    if (space.kind !== 'local') {
      const workspaces = await getElectronAPI().listRemoteWorkspaces();
      return {
        workspaces: workspaces.filter(workspace => workspaceIds.has(workspace.id)).map(workspace => ({
          workspace_id: workspace.id,
          workspace_root: workspace.remoteRoot,
          workspace_key: workspace.workspaceKey ?? null,
        })),
      };
    }
    const workspaces = await getElectronAPI().listLocalWorkspaces();
    return {
      workspaces: workspaces.filter(workspace => workspaceIds.has(workspace.id)).map((workspace) => ({
        workspace_id: workspace.id,
        workspace_root: workspace.workspace_root,
        workspace_key: workspace.workspace_key ?? null,
      })),
    };
  }, [space.kind, workspaceIdsKey]);

  const checkRecoveryStatus = useCallback(async (showSuccess = false) => {
    if (checking.current || recovering.current) return null;
    const lease = tryCapture();
    if (!lease) return null;
    checking.current = true;
    setCheckingRecovery(true);
    setRecoveryStatus(null);
    setRecoveryMessage(null);
    const checked = await settle(async (): Promise<ChatRecoveryStatus | null> => {
      const request = await recoveryRequest();
      if (!lease.isCurrent()) return null;
      const next = await runtimeJson<ChatRecoveryStatus>(lease.owner.runtimeUrl, '/api/chat-recovery/status', {
        method: 'POST',
        body: request,
      });
      if (!lease.isCurrent()) return null;
      setRecoveryStatus(next);
      if (showSuccess) {
        setRecoveryMessage({
          ok: true,
          message: next.in_sync
            ? t('chat_recovery_in_sync', {
              chats: next.filesystem_chat_count,
              segments: next.filesystem_segment_count,
            })
            : t('chat_recovery_check_complete'),
          at: Date.now(),
        });
      }
      return next;
    });
    if (!checked.ok && lease.isCurrent()) {
      const { error } = checked;
      setRecoveryMessage({
        ok: false,
        message: t('chat_recovery_check_failed', {
          reason: error instanceof Error ? error.message : String(error),
        }),
        at: Date.now(),
      });
    }
    checking.current = false;
    if (lease.isCurrent()) setCheckingRecovery(false);
    return checked.ok ? checked.value : null;
  }, [recoveryRequest, tryCapture, t]);

  useEffect(() => {
    void checkRecoveryStatus();
  }, [checkRecoveryStatus]);

  const runRecovery = useCallback(async () => {
    if (recovering.current || checking.current) return;
    const lease = tryCapture();
    const current = recoveryStatus;
    if (!lease || !current) return;
    if (current.in_sync) {
      setRecoveryMessage({
        ok: true,
        message: t('chat_recovery_in_sync', {
          chats: current.filesystem_chat_count,
          segments: current.filesystem_segment_count,
        }),
        at: Date.now(),
      });
      return;
    }

    recovering.current = true;
    setConfirmingRecovery(true);
    const ran = await settle(async () => {
      const confirmed = await confirm({
        title: t('chat_recovery_confirm_title'),
        description: t('chat_recovery_confirm_desc', {
          space: space.name,
          chats: current.missing_chat_count,
          segments: current.missing_segment_count,
        }),
        confirmLabel: t('chat_recovery_recover'),
      });
      if (!confirmed || !lease.isCurrent()) return;
      setConfirmingRecovery(false);
      setRunningRecovery(true);
      setRecoveryMessage(null);
      const request = await recoveryRequest();
      if (!lease.isCurrent()) return;
      const result = await runtimeJson<ChatRecoveryResult>(lease.owner.runtimeUrl, '/api/chat-recovery/run', {
        method: 'POST',
        body: request,
      });
      if (!lease.isCurrent()) return;
      setRecoveryStatus(result.status);
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: queryKeys.workspaceChatsAll(),
          predicate: query => query.queryKey[2] === lease.owner.runtimeUrl }),
        queryClient.invalidateQueries({ queryKey: space.kind === 'local' ? queryKeys.workspaces() : queryKeys.remoteWorkspaces() }),
      ]);
      if (!lease.isCurrent()) return;
      const fullyRecovered = result.skipped_chat_count === 0 && result.status.in_sync;
      setRecoveryMessage({
        ok: fullyRecovered,
        message: fullyRecovered
          ? result.backup_created
            ? t('chat_recovery_complete', {
              chats: result.recovered_chat_count,
              segments: result.recovered_segment_count,
            })
            : t('chat_recovery_in_sync', {
              chats: result.status.filesystem_chat_count,
              segments: result.status.filesystem_segment_count,
            })
          : t('chat_recovery_partial', {
            chats: result.recovered_chat_count,
            segments: result.recovered_segment_count,
            skipped: result.skipped_chat_count,
          }),
        at: Date.now(),
      });
    });
    if (!ran.ok && lease.isCurrent()) {
      const { error } = ran;
      setRecoveryMessage({
        ok: false,
        message: t('chat_recovery_failed', {
          reason: error instanceof Error ? error.message : String(error),
        }),
        at: Date.now(),
      });
    }
    recovering.current = false;
    if (lease.isCurrent()) {
      setConfirmingRecovery(false);
      setRunningRecovery(false);
    }
  }, [confirm, queryClient, recoveryRequest, recoveryStatus, space.kind, space.name, tryCapture, t]);

  const recoveryBusy = checkingRecovery || runningRecovery || confirmingRecovery;
  const hasMissingIndex = Boolean(
    recoveryStatus
    && (recoveryStatus.missing_chat_count > 0 || recoveryStatus.missing_segment_count > 0),
  );

  return (
    <div className="flex flex-col gap-8">
      <SettingsGroupSection title={t('settings_diagnostics')}>
        <SettingsRow
          searchId="developer-tools"
          title={t('developer')}
          description={t('developer_desc')}
          control={(
            <Button variant="outline" size="sm" onClick={() => navigate({ to: '/developer' })}>
              <CodeIcon data-icon="inline-start" aria-hidden />
              {t('developer_open')}
            </Button>
          )}
        />
        <SettingsRow
          searchId="chat-recovery"
          title={t('chat_recovery_title')}
          description={(
            <>
              {t('chat_recovery_desc', { space: space.name })}
              {!enabled && <span className="mt-1 block">{t('chat_recovery_runtime_unavailable', { space: space.name })}</span>}
              {recoveryStatus ? (
                <span className={cn('mt-1 block', recoveryStatus.in_sync ? 'text-success' : 'text-foreground/80')}>
                  {recoveryStatus.in_sync
                    ? t('chat_recovery_in_sync', {
                      chats: recoveryStatus.filesystem_chat_count,
                      segments: recoveryStatus.filesystem_segment_count,
                    })
                    : t('chat_recovery_mismatch', {
                      chats: recoveryStatus.missing_chat_count,
                      segments: recoveryStatus.missing_segment_count,
                      databaseOnly: recoveryStatus.database_only_chat_count,
                    })}
                </span>
              ) : null}
            </>
          )}
          control={(
            <>
              <Button
                type="button"
                variant="outline"
                size="sm"
                onClick={() => void checkRecoveryStatus(true)}
                disabled={recoveryBusy || !enabled}
              >
                <RefreshCwIcon data-icon="inline-start" aria-hidden className={cn(checkingRecovery && 'animate-spin')} />
                {t('chat_recovery_check')}
              </Button>
              {hasMissingIndex ? (
                <Button
                  type="button"
                  size="sm"
                  onClick={() => void runRecovery()}
                  disabled={recoveryBusy || !enabled}
                >
                  {runningRecovery ? <LoaderIcon data-icon="inline-start" aria-hidden className="animate-spin" /> : null}
                  {runningRecovery ? t('chat_recovery_recovering') : t('chat_recovery_recover')}
                </Button>
              ) : null}
            </>
          )}
        >
          {recoveryMessage ? <div className="mt-3"><SettingsInlineMessage message={recoveryMessage} /></div> : null}
        </SettingsRow>
      </SettingsGroupSection>
      <SettingsGroupSection title={t('settings_network')}>
        <GatewayCompressionSettings
          key={runtimeUrl ?? 'unavailable'}
          runtimeUrl={runtimeUrl}
          unavailableMessage={space.kind === 'local'
            ? t('runtime_target_local_unavailable')
            : t('space_settings_offline', { name: space.name })}
        />
      </SettingsGroupSection>
      {confirmDialog}
    </div>
  );
}

function ExperimentalSection() {
  const { t } = useTranslation('settings');

  return (
    <SettingsGroupSection title={t('experimental_features')} description={t('experimental_desc')}>
      {EXPERIMENTAL_FEATURE_SETTINGS.map((feature) => (
        <ExperimentalFeatureRow key={feature.id} feature={feature} />
      ))}
    </SettingsGroupSection>
  );
}

function ExperimentalFeatureRow({
  feature,
}: {
  feature: (typeof EXPERIMENTAL_FEATURE_SETTINGS)[number];
}) {
  const { t } = useTranslation('settings');
  const posthog = useAnalytics();
  const managerRuntimeUrl = useRuntimeUrl();
  const enabled = useExperimentalFeature(feature.id);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const setEnabled = async (nextEnabled: boolean) => {
    const enabledProperty = `experimental_feature_${feature.id}_enabled`;
    setSaving(true);
    setError(null);
    const settled = await settle(async () => {
      if (feature.id === 'manager_thread') {
        if (!managerRuntimeUrl) throw new Error('Runtime is unavailable. Retry when it is ready.');
        await synchronizeManagerFeature(managerRuntimeUrl, nextEnabled);
      }
      await getElectronAPI().setExperimentalFeature(feature.id, nextEnabled);
      posthog?.capture('desktop_experimental_feature_toggled', {
        feature_id: feature.id,
        enabled: nextEnabled,
        $set: {
          [enabledProperty]: nextEnabled,
        },
      });
    });
    if (!settled.ok) {
      const updateError = settled.error;
      if (feature.id === 'manager_thread' && managerRuntimeUrl) {
        await synchronizeManagerFeature(managerRuntimeUrl, enabled).catch(() => {});
      }
      setError(updateError instanceof Error ? updateError.message : String(updateError));
    }
    setSaving(false);
  };

  return (
    <SettingsRow
      searchId={`experimental-${feature.id}`}
      title={t(feature.labelKey)}
      description={(
        <>
          {t(feature.descriptionKey)}
          {error ? <span className="mt-1 block text-destructive">{error}</span> : null}
        </>
      )}
      control={(
        <Switch
          checked={enabled}
          disabled={saving}
          onCheckedChange={(checked) => void setEnabled(checked)}
          aria-label={t(feature.labelKey)}
        />
      )}
    />
  );
}

function InstallationRow({
  id,
  installation,
  loading,
  className,
  busy,
  onInstall,
}: {
  id: ClientInstallationId;
  installation: ClientInstallation | undefined;
  loading: boolean;
  className?: string;
  busy: boolean;
  onInstall: () => void;
}) {
  const { t } = useTranslation('settings');
  const isCli = id === 'zod-cli';
  const isInstalled = installation?.status === 'installed';
  const isOutdated = isCli && installation?.status === 'outdated';
  const canInstall = Boolean(installation?.canInstall);
  const disabledReason = installation?.installBlockedReason
    ? localizeClientInstallationMessage(installation.installBlockedReason, t) ?? installation.installBlockedReason
    : undefined;
  const installDisabled = loading || busy || isInstalled || !canInstall;
  const Icon = id === 'vscode-extension' ? MonitorIcon : SquareTerminalIcon;
  const title = localizeClientInstallationName(
    installation?.label ?? (id === 'vscode-extension' ? 'VS Code Extension' : 'Zod CLI'),
    t,
  );
  const commandPath = metadataText(installation, 'commandPath');
  const commandName = metadataText(installation, 'commandName');
  const packageName = metadataText(installation, 'packageName');
  const requiredVersion = metadataText(installation, 'requiredVersion');
  const downloadUrl = metadataText(installation, 'downloadUrl');
  const actionLabel = busy
    ? isOutdated
      ? t('updating')
      : t('installing')
    : isOutdated
      ? t('update')
      : isInstalled
        ? t('installed')
        : t('install');

  return (
    <div className={cn('px-3 py-3 sm:px-4', className)}>
      <div className="flex items-start gap-3">
        <div className="flex h-8 w-8 shrink-0 items-center justify-center rounded-md bg-muted text-muted-foreground">
          <Icon className="h-4 w-4" />
        </div>
        <div className="min-w-0 flex-1 space-y-2">
          <div className="flex flex-wrap items-center gap-2">
            <span className="text-sm font-medium">{title}</span>
            <StatusBadge tone={statusTone(installation?.status)} dot={Boolean(installation)}>
              {installation ? statusLabel(installation.status, t) : t('checking')}
            </StatusBadge>
            {installation?.version ? (
              <span className="font-mono text-xs text-muted-foreground">
                v{installation.version}
              </span>
            ) : null}
          </div>
          <p className="text-xs text-muted-foreground">
            {installation?.detail
              ? localizeClientInstallationMessage(installation.detail, t) ?? installation.detail
              : t('checking_installation_status')}
          </p>
          <div className="grid gap-1 text-xs text-muted-foreground">
            {requiredVersion ? <InstallMeta label={t('required')} value={requiredVersion} /> : null}
            {commandName ? <InstallMeta label={t('command')} value={commandName} /> : null}
            {commandPath ? <InstallMeta label={t('path')} value={commandPath} /> : null}
            {packageName ? <InstallMeta label={t('package')} value={packageName} /> : null}
            {downloadUrl ? <InstallMeta label="VSIX" value={downloadUrl} /> : null}
          </div>
          {installation?.installCommand ? (
            <div
              className="truncate rounded border border-border/40 bg-muted/25 px-2 py-1 font-mono text-xs text-muted-foreground"
              title={installation.installCommand}
            >
              {installation.installCommand}
            </div>
          ) : null}
          {disabledReason ? (
            <div className="text-xs text-warning">{disabledReason}</div>
          ) : null}
        </div>
        <Button
          type="button"
          variant="outline"
          size="sm"
          className="h-7 shrink-0 text-xs"
          disabled={installDisabled}
          title={disabledReason}
          onClick={onInstall}
        >
          {isOutdated ? (
            <RefreshCwIcon className={cn('mr-1 h-3 w-3', busy && 'animate-spin')} />
          ) : isInstalled ? (
            <CheckIcon className="mr-1 h-3 w-3" />
          ) : (
            <DownloadIcon className={cn('mr-1 h-3 w-3', busy && 'animate-pulse')} />
          )}
          {actionLabel}
        </Button>
      </div>
    </div>
  );
}

function InstallMeta({ label, value }: { label: string; value: string }) {
  return (
    <div className="flex min-w-0 items-baseline gap-2">
      <span className="w-16 shrink-0 text-muted-foreground/70">{label}</span>
      <span className="min-w-0 truncate font-mono" title={value}>
        {value}
      </span>
    </div>
  );
}

function orderInstallations(installations: ClientInstallation[]): ClientInstallation[] {
  return [...installations].sort(
    (left, right) =>
      CLIENT_INSTALLATION_IDS.indexOf(left.id) - CLIENT_INSTALLATION_IDS.indexOf(right.id),
  );
}

function metadataText(installation: ClientInstallation | undefined, key: string): string | null {
  const value = installation?.metadata[key];
  return typeof value === 'string' && value.length > 0 ? value : null;
}

type SettingsTranslate = (key: string, options?: Record<string, unknown>) => string;

function messageFromInstallationError(error: unknown, t: SettingsTranslate): string {
  if (error instanceof Error) {
    return localizeClientInstallationMessage(error.message, t) ?? error.message;
  }
  const message = String(error);
  return localizeClientInstallationMessage(message, t) ?? message;
}

function localizeClientInstallationMessage(
  message: string | null | undefined,
  t: SettingsTranslate,
): string | null {
  if (!message) return null;
  const trimmed = message.trim();
  if (trimmed === 'Status check failed.') return t('installation_status_check_failed');
  if (trimmed === 'Installed successfully.') return t('installed_successfully');
  if (trimmed === 'Extension installed successfully.') return t('extension_installed_successfully');
  if (trimmed === 'CLI install is unavailable.') return t('cli_install_unavailable');
  if (trimmed === 'Node.js is required to install the Zod CLI.') return t('node_required_for_cli');
  if (trimmed === 'npm is required to install the Zod CLI.') return t('npm_required_for_cli');
  if (trimmed === 'VS Code is installed, but the code CLI is not available.') {
    return t('vscode_code_cli_missing_detail');
  }
  if (trimmed === 'VS Code was not found.') return t('vscode_not_found');
  if (trimmed === 'VS Code CLI is not available.') return t('vscode_cli_unavailable');
  if (trimmed === 'VS Code CLI is not available. Install the code command and try again.') {
    return t('vscode_cli_install_command_missing');
  }
  if (trimmed === 'GitLab package download URL is not configured.') {
    return t('gitlab_package_url_missing');
  }

  const unknownInstallation = /^Unknown installation "(.+)"\.$/.exec(trimmed);
  if (unknownInstallation) {
    return t('unknown_installation', { id: unknownInstallation[1] });
  }

  const commandMissing = /^(.+) was not found on PATH\.$/.exec(trimmed);
  if (commandMissing) {
    return t('cli_command_not_found_on_path', { command: commandMissing[1] });
  }

  const commandAvailable = /^(.+) is available\.$/.exec(trimmed);
  if (commandAvailable) {
    return t('cli_command_available', { command: commandAvailable[1] });
  }

  const installedUnknownVersion = /^(.+) is installed but could not report a version\.$/.exec(trimmed);
  if (installedUnknownVersion) {
    return t('installation_version_unknown', { name: localizeClientInstallationName(installedUnknownVersion[1], t) });
  }

  const versionMismatch = /^(.+) ([^ ]+) does not match required ([^ ]+)\.$/.exec(trimmed);
  if (versionMismatch) {
    return t('installation_version_mismatch', {
      name: localizeClientInstallationName(versionMismatch[1], t),
      version: versionMismatch[2],
      requiredVersion: versionMismatch[3],
    });
  }

  const installedWithVersion = /^(.+) ([^ ]+) is installed\.$/.exec(trimmed);
  if (installedWithVersion) {
    return t('installation_installed_version', {
      name: localizeClientInstallationName(installedWithVersion[1], t),
      version: installedWithVersion[2],
    });
  }

  const installed = /^(.+) is installed\.$/.exec(trimmed);
  if (installed) {
    return t('installation_installed', { name: localizeClientInstallationName(installed[1], t) });
  }

  const notInstalled = /^(.+) is not installed\.$/.exec(trimmed);
  if (notInstalled) {
    return t('installation_not_installed', { name: localizeClientInstallationName(notInstalled[1], t) });
  }

  const vsixDownloadFailed = /^VSIX download failed: (.+)$/.exec(trimmed);
  if (vsixDownloadFailed) {
    return t('vsix_download_failed', { reason: vsixDownloadFailed[1] });
  }

  const installerFailed = /^Installer exited with code ([^.]+)\.\n?([\s\S]*)$/.exec(trimmed);
  if (installerFailed) {
    const summary = installerFailed[2]?.trim();
    return summary
      ? `${t('installer_exited_with_code', { code: installerFailed[1] })}\n${summary}`
      : t('installer_exited_with_code', { code: installerFailed[1] });
  }

  return null;
}

function localizeClientInstallationName(name: string, t: SettingsTranslate): string {
  if (name === 'Zod CLI') return t('zod_cli_name');
  if (name === 'VS Code Extension' || name === 'VS Code extension') return t('vscode_extension_name');
  return name;
}

function statusLabel(status: ClientInstallationStatus, t: (key: string) => string): string {
  if (status === 'installed') return t('installed');
  if (status === 'not_installed') return t('not_installed');
  if (status === 'outdated') return t('outdated');
  return t('unavailable');
}

function statusTone(status: ClientInstallationStatus | undefined): StatusTone {
  if (status === 'installed') return 'success';
  if (status === 'not_installed' || status === 'outdated') return 'warning';
  if (status === 'unavailable') return 'danger';
  return 'running';
}

function NumberRow({
  label,
  value,
  min,
  max,
  step,
  onChange,
  searchId,
}: {
  searchId?: string;
  label: string;
  value: number;
  min: number;
  max: number;
  step: number;
  onChange: (value: number) => void;
}) {
  return (
    <SettingsRow
      searchId={searchId}
      title={label}
      control={(
        <Input
          type="number"
          aria-label={label}
          min={min}
          max={max}
          step={step}
          value={value}
          onChange={(event) => {
            const next = Number(event.target.value);
            if (Number.isFinite(next)) onChange(next);
          }}
          className="h-8 w-28 text-sm tabular-nums"
        />
      )}
    />
  );
}

function CheckRow({
  label,
  checked,
  onChange,
  searchId,
}: {
  searchId?: string;
  label: string;
  checked: boolean;
  onChange: (checked: boolean) => void;
}) {
  return (
    <SettingsRow
      searchId={searchId}
      title={label}
      control={<Switch checked={checked} onCheckedChange={onChange} aria-label={label} />}
    />
  );
}
