import { useEffect, useMemo, useRef, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { useTranslation } from 'react-i18next';
import { RuntimeFilesystemClient } from 'cairnly-runtime-bindings/filesystem';
import { CaseSensitiveIcon, RefreshCwIcon, WholeWordIcon, XIcon } from 'lucide-react';
import { useRuntimeUrlForWorkspace } from '@/providers/host-state-provider';
import { Input } from '@/ui/input';
import { Button } from '@/ui/button';
import { TreeSurface, type TreeSurfaceItem } from './TreeSurface';
import { FileTypeIcon } from './FileTypeIcon';
import { useFileSearch } from './FileSearchContext';

export function FileTreeSearch({
  workspaceId,
  enabled,
  onOpenFile,
  active,
}: {
  workspaceId: string;
  enabled: boolean;
  onOpenFile: (
    path: string,
    location?: { line: number; column?: number },
  ) => void;
  active: boolean;
}) {
  const { t } = useTranslation('chat');
  const { setOpen } = useFileSearch();
  const runtimeUrl = useRuntimeUrlForWorkspace(workspaceId);
  const [query, setQuery] = useState('');
  const [debounced, setDebounced] = useState('');
  const [caseSensitive, setCaseSensitive] = useState(false);
  const [wholeWord, setWholeWord] = useState(false);
  const input = useRef<HTMLInputElement>(null);
  const results = useRef<HTMLDivElement>(null);
  const [selectedFilePath, setSelectedFilePath] = useState<string | null>(null);
  useEffect(() => {
    if (active) input.current?.focus();
  }, [active]);
  useEffect(() => {
    const timer = setTimeout(() => setDebounced(query), 250);
    return () => clearTimeout(timer);
  }, [query]);
  const search = useQuery({
    queryKey: [
      'workspace-content-search',
      workspaceId,
      runtimeUrl,
      debounced,
      caseSensitive,
      wholeWord,
    ],
    queryFn: ({ signal }) =>
      new RuntimeFilesystemClient(runtimeUrl!, workspaceId).search(
        { query: debounced, caseSensitive, wholeWord },
        signal,
      ),
    enabled: enabled && active && Boolean(runtimeUrl) && debounced.length > 0,
    staleTime: 5000,
    gcTime: 30_000,
    retry: false,
    refetchOnWindowFocus: false,
  });
  const pending = query !== debounced || search.isFetching;
  const data = query && !pending ? search.data : undefined;
  const treeItems = useMemo<TreeSurfaceItem[]>(
    () =>
      data?.files.map((file) => ({
        path: file.path,
        kind: 'file',
        decoration: {
          text: String(file.matches.length),
          title: t('content_search_file_count', { count: file.matches.length }),
        },
      })) ?? [],
    [data, t],
  );
  const selectedFile = data?.files.find(
    (file) => file.path === selectedFilePath,
  );

  return (
    <div
      className="flex h-full min-h-0 flex-col"
      onKeyDown={(event) => {
        if (event.key === 'Escape') {
          event.preventDefault();
          setOpen(false);
        }
      }}
    >
      <>
        <div className="relative mx-1.5 my-1 shrink-0">
          <Input
            ref={input}
            value={query}
            maxLength={512}
            className="h-7 pl-2 pr-20 text-xs"
            aria-label={t('search_files')}
            placeholder={t('content_search_placeholder')}
            onChange={(event) => setQuery(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === 'ArrowDown') {
                event.preventDefault();
                const tree = results.current?.querySelector(
                  'file-tree-container',
                )?.shadowRoot;
                const focused =
                  tree?.querySelector<HTMLElement>(
                    '[role="treeitem"][tabindex="0"]',
                  ) ?? tree?.querySelector<HTMLElement>('[role="treeitem"]');
                focused?.focus();
              }
              if (event.key === 'Enter' && data?.files[0]) {
                const file = data.files[0];
                onOpenFile(file.path, file.matches[0]);
              }
            }}
          />
          <div className="absolute right-0.5 top-0.5 flex gap-0.5">
            <Button
              variant={caseSensitive ? 'secondary' : 'ghost'}
              size="icon-xs"
              className="size-6"
              title={t('content_search_case')}
              aria-label={t('content_search_case')}
              aria-pressed={caseSensitive}
              onClick={() => setCaseSensitive(!caseSensitive)}
            >
              <CaseSensitiveIcon size="1em" aria-hidden />
            </Button>
            <Button
              variant={wholeWord ? 'secondary' : 'ghost'}
              size="icon-xs"
              className="size-6"
              title={t('content_search_word')}
              aria-label={t('content_search_word')}
              aria-pressed={wholeWord}
              onClick={() => setWholeWord(!wholeWord)}
            >
              <WholeWordIcon size="1em" aria-hidden />
            </Button>
            <Button
              variant="ghost"
              size="icon-xs"
              className="size-6"
              title={t('clear_file_search')}
              aria-label={t('clear_file_search')}
              onClick={() => {
                setQuery('');
                input.current?.focus();
              }}
            >
              <XIcon size="1em" aria-hidden />
            </Button>
          </div>
        </div>
        <div
          role="status"
          className="flex items-center justify-between gap-1 px-2 pb-1 text-xs text-muted-foreground"
        >
          <span>
            {!query
              ? t('content_search_hint')
              : pending
                ? t('content_search_loading')
                : search.error
                  ? t('could_not_load_files')
                  : t('content_search_count', {
                      count: data?.count ?? 0,
                      files: data?.files.length ?? 0,
                    })}
          </span>
          <Button
            variant="ghost"
            size="icon-xs"
            className="size-5 shrink-0"
            title={t('refresh_files')}
            aria-label={t('refresh_files')}
            disabled={!debounced || pending}
            onClick={() => void search.refetch()}
          >
            <RefreshCwIcon size="1em" aria-hidden />
          </Button>
        </div>
        {search.error && query && !pending && (
          <p role="alert" className="px-3 pb-2 text-xs text-destructive">
            {search.error.message}
          </p>
        )}
        <div
          ref={results}
          role="region"
          aria-label={t('file_search_results')}
          className="flex min-h-0 flex-1 flex-col"
        >
          {treeItems.length > 0 && (
            <div
              className={
                selectedFile
                  ? 'min-h-24 flex-1 overflow-hidden'
                  : 'min-h-0 flex-1 overflow-hidden'
              }
            >
              <TreeSurface
                dragWorkspaceId={workspaceId}
                items={treeItems}
                initialExpansion="open"
                onSelect={(item) => {
                  const file = data?.files.find(
                    (file) => file.path === item.path,
                  );
                  if (!file) return;
                  setSelectedFilePath(file.path);
                  onOpenFile(file.path, file.matches[0]);
                }}
              />
            </div>
          )}
          {selectedFile && (
            <section
              className="flex max-h-[55%] min-h-0 shrink-0 flex-col border-t border-border/40"
              aria-label={t('content_search_file_matches', {
                path: selectedFile.path,
              })}
            >
              <div
                className="flex shrink-0 items-center gap-1.5 px-2 py-1 text-xs"
                title={selectedFile.path}
              >
                <FileTypeIcon path={selectedFile.path} />
                <span className="min-w-0 flex-1 truncate">
                  {selectedFile.path}
                </span>
                <span className="text-muted-foreground">
                  {selectedFile.matches.length}
                </span>
              </div>
              <div className="min-h-0 overflow-auto pb-2">
                {selectedFile.matches.map((match, index) => (
                  <button
                    key={`${match.line}:${match.column}:${index}`}
                    type="button"
                    title={`${selectedFile.path}:${match.line}:${match.column}`}
                    className="flex h-6 w-full items-center gap-2 rounded px-3 text-left text-xs hover:bg-hover focus-visible:bg-accent focus-visible:outline-hidden"
                    onClick={() =>
                      onOpenFile(selectedFile.path, {
                        line: match.line,
                        column: match.column,
                      })
                    }
                  >
                    <span className="w-6 shrink-0 text-right text-muted-foreground">
                      {match.line}
                    </span>
                    <span className="truncate whitespace-pre">
                      {match.text.slice(0, match.start)}
                      <mark className="rounded-sm bg-warning/25 text-inherit">
                        {match.text.slice(match.start, match.end)}
                      </mark>
                      {match.text.slice(match.end)}
                    </span>
                  </button>
                ))}
              </div>
            </section>
          )}
          {data && (data.truncated || data.skippedFiles > 0) && (
            <p className="p-2 text-xs text-muted-foreground">
              {t('content_search_limited', { skipped: data.skippedFiles })}
            </p>
          )}
        </div>
      </>
    </div>
  );
}
