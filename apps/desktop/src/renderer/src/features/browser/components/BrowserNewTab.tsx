import { useTranslation } from 'react-i18next';
import { useState } from 'react';
import {
  ArrowRightIcon,
  ClockIcon,
  GlobeIcon,
  SearchIcon,
  StarIcon,
} from 'lucide-react';
import type { BrowserLibrarySnapshot } from '@shared/browser-library-types';
import { resolveQuery } from '@shared/browser-url';

export function siteName(url: string): string {
  try {
    return new URL(url).hostname.replace(/^www\./, '') || url;
  } catch {
    return url;
  }
}
export function SiteIcon({ url }: { url: string }) {
  return (
    <span
      aria-hidden
      className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg bg-muted font-medium text-muted-foreground"
    >
      {siteName(url).slice(0, 1).toUpperCase() || (
        <GlobeIcon className="h-4 w-4" />
      )}
    </span>
  );
}
export function BrowserNewTab({
  library,
  onNavigate,
  onLibrary,
}: {
  library: BrowserLibrarySnapshot;
  onNavigate: (url: string) => void;
  onLibrary: (kind: 'bookmarks' | 'history') => void;
}) {
  const { t } = useTranslation('chat');
  const [query, setQuery] = useState('');
  return (
    <div
      data-browser-new-tab
      className="absolute inset-0 overflow-y-auto bg-background px-5 py-8"
    >
      <div className="mx-auto flex w-full max-w-xl flex-col gap-7">
        <div className="flex items-center gap-2 text-xs font-medium text-muted-foreground">
          <GlobeIcon className="h-4 w-4" />
          {t('browser_name_heading')}
        </div>
        <div>
          <h1 className="text-xl font-semibold tracking-tight text-foreground">
            {t('browser_new_tab_heading')}
          </h1>
          <p className="mt-1.5 text-xs text-muted-foreground">
            {t('browser_new_tab_description')}
          </p>
        </div>
        <form
          onSubmit={(event) => {
            event.preventDefault();
            if (query.trim())
              onNavigate(resolveQuery(query, library.preferences.searchEngine));
          }}
          className="flex items-center gap-3 rounded-xl border border-border bg-card px-3 py-2 shadow-xs focus-within:border-ring/50 focus-within:ring-2 focus-within:ring-ring/10"
        >
          <SearchIcon
            className="h-4 w-4 shrink-0 text-muted-foreground"
            aria-hidden
          />
          <input
            aria-label={t('browser_search_web')}
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            placeholder={t('browser_new_tab_search')}
            autoComplete="off"
            spellCheck={false}
            className="min-w-0 flex-1 bg-transparent py-1 text-sm outline-hidden placeholder:text-muted-foreground"
          />
          <button
            type="submit"
            aria-label={t('browser_search')}
            disabled={!query.trim()}
            className="flex h-7 w-7 items-center justify-center rounded-lg bg-muted text-muted-foreground hover:bg-hover disabled:opacity-40"
          >
            <ArrowRightIcon className="h-4 w-4" />
          </button>
        </form>
        <section aria-label={t('browser_bookmarks')}>
          <div className="mb-3 flex items-center justify-between">
            <h2 className="flex items-center gap-2 text-xs font-medium">
              <StarIcon className="h-3.5 w-3.5 text-muted-foreground" />
              {t('browser_bookmarks')}
            </h2>
            <button
              onClick={() => onLibrary('bookmarks')}
              className="text-xs text-muted-foreground hover:text-foreground"
            >
              {t('browser_view_all')}
            </button>
          </div>
          {library.bookmarks.length ? (
            <div className="grid grid-cols-[repeat(auto-fit,minmax(130px,1fr))] gap-2">
              {library.bookmarks.slice(0, 8).map((bookmark) => (
                <button
                  key={bookmark.id}
                  data-url={bookmark.url}
                  title={bookmark.url}
                  onClick={() => onNavigate(bookmark.url)}
                  className="flex min-w-0 items-center gap-2.5 rounded-lg border border-border/60 p-2 text-left hover:border-border hover:bg-hover focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-ring"
                >
                  <SiteIcon url={bookmark.url} />
                  <span className="min-w-0">
                    <span className="block truncate text-xs font-medium">
                      {bookmark.title}
                    </span>
                    <span className="block truncate text-2xs text-muted-foreground">
                      {siteName(bookmark.url)}
                    </span>
                  </span>
                </button>
              ))}
            </div>
          ) : (
            <div className="rounded-lg border border-dashed border-border px-4 py-5 text-xs text-muted-foreground">
              {t('browser_bookmarks_empty_hint')}
            </div>
          )}
        </section>
        <section aria-label={t('browser_recently_visited')}>
          <div className="mb-2 flex items-center justify-between">
            <h2 className="flex items-center gap-2 text-xs font-medium">
              <ClockIcon className="h-3.5 w-3.5 text-muted-foreground" />
              {t('browser_recently_visited')}
            </h2>
            <button
              onClick={() => onLibrary('history')}
              className="text-xs text-muted-foreground hover:text-foreground"
            >
              {t('browser_view_history')}
            </button>
          </div>
          {library.history.length ? (
            <div className="divide-y divide-border/50">
              {library.history.slice(0, 5).map((entry) => (
                <button
                  key={entry.url}
                  onClick={() => onNavigate(entry.url)}
                  className="flex w-full min-w-0 items-center gap-3 rounded-md py-2 text-left hover:bg-hover focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-ring"
                >
                  <SiteIcon url={entry.url} />
                  <span className="min-w-0 flex-1">
                    <span className="block truncate text-xs font-medium">
                      {entry.title}
                    </span>
                    <span className="block truncate text-2xs text-muted-foreground">
                      {siteName(entry.url)}
                    </span>
                  </span>
                  <ArrowRightIcon className="h-3 w-3 shrink-0 text-muted-foreground" />
                </button>
              ))}
            </div>
          ) : (
            <p className="py-3 text-xs text-muted-foreground">
              {t('browser_recent_empty')}
            </p>
          )}
        </section>
      </div>
    </div>
  );
}
