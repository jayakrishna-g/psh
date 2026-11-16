import { useTranslation } from 'react-i18next';
import { useMemo, useState } from 'react';
import {
  ArrowUpRightIcon,
  ClockIcon,
  DownloadIcon,
  PencilIcon,
  SearchIcon,
  StarIcon,
  Trash2Icon,
  XIcon,
} from 'lucide-react';
import { Button } from '@/ui/button';
import type {
  BrowserBookmark,
  BrowserLibrarySnapshot,
  BrowserLibraryUpdate,
} from '@shared/browser-library-types';
import { SiteIcon, siteName } from './BrowserNewTab';
import { settle } from '@/lib/settle';

type Props = {
  kind: 'bookmarks' | 'history';
  library: BrowserLibrarySnapshot;
  onClose: () => void;
  onNavigate: (url: string) => void;
  onNewTab: (url: string) => void;
  onEdit: (bookmark: BrowserBookmark) => void;
  onUpdate: (request: BrowserLibraryUpdate) => Promise<unknown>;
  onImport: () => void;
};
export function BrowserLibraryPanel({
  kind,
  library,
  onClose,
  onNavigate,
  onNewTab,
  onEdit,
  onUpdate,
  onImport,
}: Props) {
  const { t, i18n } = useTranslation('chat');
  const [query, setQuery] = useState('');
  const [confirmClear, setConfirmClear] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [pending, setPending] = useState(false);
  const bookmarks = kind === 'bookmarks';
  const entries = useMemo(
    () =>
      (bookmarks ? library.bookmarks : library.history).filter((entry) =>
        `${entry.title} ${entry.url}`
          .toLowerCase()
          .includes(query.trim().toLowerCase()),
      ),
    [bookmarks, library, query],
  );
  const update = async (request: BrowserLibraryUpdate) => {
    setPending(true);
    setError(null);
    const updated = await settle(async () => {
      await onUpdate(request);
      setConfirmClear(false);
    });
    if (!updated.ok) {
      const { error } = updated;
      setError(error instanceof Error ? error.message : String(error));
    }
    setPending(false);
  };
  return (
    <div
      data-browser-library
      className="absolute inset-0 flex min-h-0 flex-col bg-background"
    >
      <div className="flex items-start gap-3 border-b border-border px-5 py-4">
        <div className="min-w-0 flex-1">
          <h1 className="flex items-center gap-2 text-base font-semibold">
            {bookmarks ? (
              <StarIcon className="h-4 w-4" />
            ) : (
              <ClockIcon className="h-4 w-4" />
            )}
            {bookmarks ? t('browser_bookmarks') : t('browser_history')}
          </h1>
          <p className="mt-1 text-xs text-muted-foreground">
            {bookmarks
              ? t('browser_bookmarks_description')
              : t('browser_history_description')}
          </p>
        </div>
        <Button
          variant="ghost"
          size="icon"
          aria-label={t('browser_close_library')}
          onClick={onClose}
          className="h-7 w-7"
        >
          <XIcon className="h-4 w-4" />
        </Button>
      </div>
      <div className="flex items-center gap-2 px-5 py-3">
        <div className="flex min-w-0 flex-1 items-center gap-2 rounded-lg border border-border bg-muted/30 px-2.5">
          <SearchIcon className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
          <input
            aria-label={
              bookmarks
                ? t('browser_search_bookmarks')
                : t('browser_search_history')
            }
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            placeholder={
              bookmarks
                ? t('browser_search_bookmarks')
                : t('browser_search_history')
            }
            className="min-w-0 flex-1 bg-transparent py-2 text-xs outline-hidden"
          />
        </div>
        <Button
          data-library-import
          variant="ghost"
          size="sm"
          onClick={onImport}
          className="gap-1.5 text-xs"
        >
          <DownloadIcon className="h-3.5 w-3.5" />
          {t('browser_import_apply')}
        </Button>
        {!bookmarks && (
          <Button
            variant="ghost"
            size="sm"
            disabled={!library.history.length || pending}
            onClick={() => setConfirmClear(true)}
            className="text-xs"
          >
            {t('browser_clear_history')}
          </Button>
        )}
      </div>
      {confirmClear && (
        <div
          role="alert"
          className="mx-5 mb-3 rounded-lg border border-border bg-muted/30 p-3 text-xs"
        >
          <p>{t('browser_clear_history_confirm')}</p>
          <div className="mt-2 flex gap-2">
            <Button
              size="sm"
              variant="destructive"
              disabled={pending}
              onClick={() => void update({ type: 'clearHistory' })}
            >
              {t('browser_clear_history')}
            </Button>
            <Button
              size="sm"
              variant="ghost"
              onClick={() => setConfirmClear(false)}
            >
              {t('browser_cancel')}
            </Button>
          </div>
        </div>
      )}
      {error && (
        <p role="alert" className="px-5 pb-2 text-xs text-destructive">
          {error}
        </p>
      )}
      <div className="min-h-0 flex-1 overflow-y-auto px-3 pb-4">
        {!entries.length && (
          <div className="px-3 py-12 text-center text-xs text-muted-foreground">
            {query
              ? t('browser_no_matching_pages')
              : bookmarks
                ? t('browser_bookmarks_empty')
                : t('browser_history_empty')}
          </div>
        )}
        {entries.map((entry) => (
          <div
            key={'id' in entry ? entry.id : entry.url}
            data-library-entry
            className="group flex min-w-0 items-center gap-2 rounded-lg px-2 py-2 hover:bg-hover"
          >
            <button
              onClick={() => onNavigate(entry.url)}
              className="flex min-w-0 flex-1 items-center gap-3 text-left focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-ring"
            >
              <SiteIcon url={entry.url} />
              <span className="min-w-0">
                <span className="block truncate text-xs font-medium">
                  {entry.title}
                </span>
                <span className="block truncate text-2xs text-muted-foreground">
                  {siteName(entry.url)}
                  {!bookmarks && 'lastVisited' in entry
                    ? ` · ${new Date(entry.lastVisited).toLocaleString(i18n.resolvedLanguage, { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' })}`
                    : ''}
                </span>
              </span>
            </button>
            <Button
              size="icon"
              variant="ghost"
              className="h-7 w-7 shrink-0"
              aria-label={t('browser_open_new_tab')}
              onClick={() => onNewTab(entry.url)}
            >
              <ArrowUpRightIcon className="h-3.5 w-3.5" />
            </Button>
            {'id' in entry && (
              <Button
                size="icon"
                variant="ghost"
                className="h-7 w-7 shrink-0"
                aria-label={t('browser_edit_bookmark')}
                onClick={() => onEdit(entry)}
              >
                <PencilIcon className="h-3.5 w-3.5" />
              </Button>
            )}
            <Button
              size="icon"
              variant="ghost"
              className="h-7 w-7 shrink-0"
              disabled={pending}
              aria-label={
                bookmarks
                  ? t('browser_remove_bookmark')
                  : t('browser_remove_history')
              }
              onClick={() =>
                void update(
                  'id' in entry
                    ? { type: 'removeBookmark', id: entry.id }
                    : { type: 'removeHistory', url: entry.url },
                )
              }
            >
              <Trash2Icon className="h-3.5 w-3.5" />
            </Button>
          </div>
        ))}
      </div>
    </div>
  );
}
