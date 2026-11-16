import { useEffect, useEffectEvent, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useDebouncedValue } from '@tanstack/react-pacer';
import { ExternalLinkIcon, Loader2Icon, PackagePlusIcon, PaletteIcon, RefreshCwIcon, SearchIcon } from 'lucide-react';
import {
  importOpenVsxThemeExtension,
  searchOpenVsxThemes,
  type OpenVsxThemeExtension,
  type OpenVsxThemeSort,
} from '@/lib/theme/open-vsx-themes';
import {
  getCustomThemes,
  getStoredCustomThemeCollection,
  replaceCustomThemeCollection,
  type ThemeDefinition,
} from '@/lib/theme/palette';
import { getElectronAPI } from '@/lib/rpc';
import { Alert, AlertDescription } from '@/ui/alert';
import { Button } from '@/ui/button';
import { useConfirmDialog } from '@/ui/confirm-dialog';
import { InputGroup, InputGroupAddon, InputGroupInput } from '@/ui/input-group';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/ui/select';

const DOWNLOAD_FORMAT = new Intl.NumberFormat(undefined, { notation: 'compact', maximumFractionDigits: 1 });
const SUGGESTED_SEARCHES = ['Dracula', 'Catppuccin', 'Nord', 'Tokyo Night'];
const SORT_OPTIONS: ReadonlyArray<{ value: OpenVsxThemeSort; labelKey: string }> = [
  { value: 'downloadCount', labelKey: 'theme_search_sort_downloads' },
  { value: 'rating', labelKey: 'theme_search_sort_rating' },
  { value: 'timestamp', labelKey: 'theme_search_sort_newest' },
  { value: 'relevance', labelKey: 'theme_search_sort_relevance' },
];
const SEARCH_DEBOUNCE_MS = 350;

function ThemeExtensionIcon({ extension }: { extension: OpenVsxThemeExtension }) {
  const [failed, setFailed] = useState(false);
  return (
    <div className="flex size-10 shrink-0 items-center justify-center overflow-hidden rounded-lg bg-muted text-muted-foreground">
      {extension.iconUrl && !failed ? (
        <img
          alt=""
          className="size-full object-cover"
          loading="lazy"
          referrerPolicy="no-referrer"
          src={extension.iconUrl}
          onError={() => setFailed(true)}
        />
      ) : (
        <PaletteIcon className="size-4" />
      )}
    </div>
  );
}

/**
 * The Add theme dialog's search: T3 Code's ThemeSearchSection. Typing
 * searches Open VSX (debounced); Install downloads and converts the
 * extension's themes as one collection, and Update replaces that collection
 * after a confirm, since it drops local edits.
 *
 * Portions copyright (c) 2026 T3 Tools Inc., used under the MIT License
 * (https://github.com/pingdotgg/t3code/blob/main/LICENSE).
 */
export function ThemeSearchSection({
  open,
  onInstalled,
}: {
  open: boolean;
  onInstalled: (themes: ReadonlyArray<ThemeDefinition>, context: { updated: boolean }) => void;
}) {
  const { t } = useTranslation('settings');
  const { confirm, confirmDialog } = useConfirmDialog();
  const [query, setQuery] = useState('');
  const [sortBy, setSortBy] = useState<OpenVsxThemeSort>('downloadCount');
  const [results, setResults] = useState<ReadonlyArray<OpenVsxThemeExtension> | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [isSearching, setIsSearching] = useState(false);
  const [installingId, setInstallingId] = useState<string | null>(null);
  const requestRef = useRef<AbortController | null>(null);
  // Only successful searches are recorded, and a search reruns after an
  // install only when its query or sort changed, so an install error stays.
  const [lastSearchKey, setLastSearchKey] = useState<string | null>(null);
  const [handledSearch, setHandledSearch] = useState<{ key: string; query: string; shouldFetch: boolean } | null>(null);
  const [searchInterrupted, setSearchInterrupted] = useState(false);

  const [wasOpen, setWasOpen] = useState(open);
  if (open !== wasOpen) {
    setWasOpen(open);
    if (open) {
      setQuery('');
      setSortBy('downloadCount');
      setResults(null);
      setError(null);
      setIsSearching(false);
      setInstallingId(null);
      setLastSearchKey(null);
      setHandledSearch(null);
      setSearchInterrupted(false);
    }
  }

  useEffect(() => {
    if (!open) return;
    return () => {
      requestRef.current?.abort();
      requestRef.current = null;
    };
  }, [open]);

  const queryCleared = !query.trim() && installingId === null;
  if (
    queryCleared &&
    (results !== null || error !== null || isSearching || lastSearchKey !== null || handledSearch !== null)
  ) {
    setResults(null);
    setError(null);
    setIsSearching(false);
    setLastSearchKey(null);
    setHandledSearch(null);
  }

  useEffect(() => {
    if (!queryCleared) return;
    requestRef.current?.abort();
    requestRef.current = null;
  }, [queryCleared]);

  const startRequest = () => {
    requestRef.current?.abort();
    const controller = new AbortController();
    requestRef.current = controller;
    return controller;
  };

  const fetchResults = (trimmed: string, controller: AbortController) => {
    const key = `${trimmed}\u0000${sortBy}`;
    void searchOpenVsxThemes(trimmed, { signal: controller.signal, sortBy })
      .then(
        (nextResults) => {
          if (controller.signal.aborted) return;
          setResults(nextResults);
          setLastSearchKey(key);
        },
        (cause: unknown) => {
          if (controller.signal.aborted) return;
          setResults(null);
          setLastSearchKey(null);
          setError(cause instanceof Error ? cause.message : t('theme_search_failed'));
        },
      )
      .then(() => {
        if (requestRef.current !== controller) return;
        requestRef.current = null;
        setIsSearching(false);
      });
  };

  const runSearch = (searchText: string) => {
    const trimmed = searchText.trim();
    if (!trimmed) return;
    setError(null);
    setIsSearching(true);
    fetchResults(trimmed, startRequest());
  };

  const [debouncedQuery] = useDebouncedValue(query.trim(), { wait: SEARCH_DEBOUNCE_MS });
  const searchKey = `${debouncedQuery}\u0000${sortBy}`;
  const searchSettled = open && installingId === null && debouncedQuery !== '' && debouncedQuery === query.trim();

  const keyChanged = handledSearch?.key !== searchKey;
  if (searchSettled && (keyChanged || searchInterrupted)) {
    const shouldFetch = lastSearchKey !== searchKey;
    setHandledSearch({ key: searchKey, query: debouncedQuery, shouldFetch });
    setSearchInterrupted(false);
    if (shouldFetch || keyChanged) setError(null);
    setIsSearching(shouldFetch);
  }

  const fetchHandledSearch = useEffectEvent((searchText: string) => {
    fetchResults(searchText, startRequest());
  });

  useEffect(() => {
    if (!handledSearch) return;
    if (handledSearch.shouldFetch) {
      fetchHandledSearch(handledSearch.query);
      return;
    }
    requestRef.current?.abort();
    requestRef.current = null;
  }, [handledSearch]);

  const handleInstall = async (extension: OpenVsxThemeExtension) => {
    setError(null);
    let installedCollection: ReadonlyArray<ThemeDefinition>;
    try {
      installedCollection = getStoredCustomThemeCollection(extension.collectionId);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : t('theme_search_install_failed'));
      return;
    }
    const updated = installedCollection.length > 0;
    if (updated) {
      const ok = await confirm({
        title: t('theme_search_update_title', { name: extension.name }),
        description: t('theme_search_update_body'),
        confirmLabel: t('theme_search_update_confirm'),
      });
      if (!ok) return;
    }

    const controller = startRequest();
    setIsSearching(false);
    setSearchInterrupted(true);
    setInstallingId(extension.id);
    try {
      const themes = await importOpenVsxThemeExtension(extension, controller.signal);
      if (!controller.signal.aborted) {
        const imported = replaceCustomThemeCollection(extension.collectionId, themes, {
          expectedCollection: installedCollection,
        });
        onInstalled(imported, { updated });
      }
    } catch (cause) {
      if (!controller.signal.aborted) {
        setError(cause instanceof Error ? cause.message : t('theme_search_install_failed'));
      }
    }
    if (requestRef.current === controller) {
      requestRef.current = null;
      setInstallingId(null);
    }
  };

  return (
    <section className="space-y-3" aria-labelledby="theme-search-heading">
      <div>
        <h3 className="text-sm font-medium" id="theme-search-heading">
          {t('theme_search_heading')}
        </h3>
        <p className="mt-0.5 text-xs text-muted-foreground">{t('theme_search_description')}</p>
      </div>
      <InputGroup>
        <InputGroupAddon>
          {isSearching ? (
            <Loader2Icon className="size-4 animate-spin" aria-hidden />
          ) : (
            <SearchIcon className="size-4" aria-hidden />
          )}
        </InputGroupAddon>
        <InputGroupInput
          aria-label={t('theme_search_label')}
          autoFocus
          onChange={(event) => setQuery(event.currentTarget.value)}
          onKeyDown={(event) => {
            if (event.nativeEvent.isComposing || event.keyCode === 229) return;
            if (event.key === 'Enter' && !isSearching && installingId === null) runSearch(query.trim());
          }}
          placeholder={t('theme_search_placeholder')}
          type="search"
          value={query}
        />
      </InputGroup>

      {!isSearching || results !== null ? (
        <div className="flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between">
          <div className="flex min-w-0 flex-wrap items-center gap-1.5">
            <p className="text-xs text-muted-foreground">{t('theme_search_popular')}</p>
            {SUGGESTED_SEARCHES.map((suggestion) => (
              <Button
                key={suggestion}
                disabled={installingId !== null}
                size="xs"
                variant="ghost"
                onClick={() => {
                  if (query.trim() === suggestion) runSearch(suggestion);
                  else setQuery(suggestion);
                }}
              >
                {suggestion}
              </Button>
            ))}
          </div>
          {results && results.length > 0 ? (
            <div className="flex shrink-0 items-center justify-end gap-2">
              <p className="text-xs text-muted-foreground">{t('theme_search_sort')}</p>
              <Select
                disabled={installingId !== null}
                value={sortBy}
                onValueChange={(value) => {
                  const next = SORT_OPTIONS.find((option) => option.value === value)?.value;
                  if (next) setSortBy(next);
                }}
              >
                <SelectTrigger className="h-7 w-40" aria-label={t('theme_search_sort_label')}>
                  <SelectValue>{t(SORT_OPTIONS.find((option) => option.value === sortBy)!.labelKey)}</SelectValue>
                </SelectTrigger>
                <SelectContent align="end">
                  {SORT_OPTIONS.map((option) => (
                    <SelectItem key={option.value} value={option.value}>
                      {t(option.labelKey)}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
          ) : null}
        </div>
      ) : null}

      <div className="sr-only" role="status">
        {isSearching ? t('theme_search_searching') : results ? t('theme_search_found', { count: results.length }) : ''}
      </div>

      {error ? (
        <Alert variant="destructive" role="status" aria-live="polite">
          <AlertDescription>{error}</AlertDescription>
        </Alert>
      ) : null}

      {isSearching && results === null ? (
        <div className="flex min-h-20 items-center justify-center gap-2 text-sm text-muted-foreground">
          <Loader2Icon className="size-4 animate-spin" aria-hidden /> {t('theme_search_searching')}
        </div>
      ) : null}

      {results ? (
        results.length === 0 ? (
          <div className="flex min-h-40 flex-col items-center justify-center rounded-2xl border border-dashed text-center">
            <p className="text-sm font-medium">{t('theme_search_none_title')}</p>
            <p className="mt-1 text-xs text-muted-foreground">{t('theme_search_none_body')}</p>
          </div>
        ) : (
          <div className="grid gap-2 sm:grid-cols-2">
            {results.map((extension) => {
              const isInstalling = installingId === extension.id;
              const isInstalled = getCustomThemes().some((theme) => theme.collection?.id === extension.collectionId);
              const label = isInstalling
                ? t(isInstalled ? 'theme_search_updating' : 'theme_search_installing')
                : t(isInstalled ? 'theme_search_update' : 'theme_search_install');
              return (
                <article
                  className="group flex min-w-0 flex-col gap-3 rounded-xl border border-border/70 bg-card/60 p-3 transition-colors hover:bg-hover"
                  key={extension.id}
                >
                  <div className="flex min-w-0 gap-3">
                    <ThemeExtensionIcon key={extension.iconUrl} extension={extension} />
                    <div className="min-w-0 flex-1">
                      <h4 className="truncate text-sm font-medium">{extension.name}</h4>
                      <p className="truncate text-xs text-muted-foreground">
                        {t('theme_search_downloads', {
                          publisher: extension.publisher,
                          count: DOWNLOAD_FORMAT.format(extension.downloadCount),
                        } as Record<string, string>)}
                      </p>
                    </div>
                  </div>
                  <p className="line-clamp-2 min-h-8 text-xs leading-4 text-muted-foreground">
                    {extension.description || t('theme_search_default_description')}
                  </p>
                  <div className="mt-auto flex items-center justify-between gap-2">
                    <div className="flex min-w-0 items-center gap-2">
                      {extension.sourceUrl ? (
                        <Button
                          aria-label={t('theme_search_view_source', { name: extension.name })}
                          title={t('theme_search_view_source', { name: extension.name })}
                          size="icon-micro"
                          variant="ghost-muted"
                          onClick={() => void getElectronAPI().openExternalUrl(extension.sourceUrl!)}
                        >
                          <ExternalLinkIcon className="size-3.5" />
                        </Button>
                      ) : null}
                    </div>
                    <Button
                      aria-label={`${label} ${extension.name}`}
                      disabled={installingId !== null}
                      size="xs"
                      variant="outline"
                      onClick={() => void handleInstall(extension)}
                    >
                      {isInstalling ? (
                        <Loader2Icon className="animate-spin" />
                      ) : isInstalled ? (
                        <RefreshCwIcon />
                      ) : (
                        <PackagePlusIcon />
                      )}
                      {label}
                    </Button>
                  </div>
                </article>
              );
            })}
          </div>
        )
      ) : null}
      {confirmDialog}
    </section>
  );
}
