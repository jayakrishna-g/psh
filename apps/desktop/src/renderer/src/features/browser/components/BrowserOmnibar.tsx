import { useTranslation } from 'react-i18next';
import {
  forwardRef,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import { createPortal } from 'react-dom';
import {
  ArrowUpRightIcon,
  ClockIcon,
  GlobeIcon,
  LockIcon,
  SearchIcon,
  StarIcon,
} from 'lucide-react';
import { cn } from '@/lib/utils';
import { MENU_SURFACE_CLASS } from '@/ui/menu-surface';
import {
  browserSearchUrl,
  isBrowserNewTab,
  looksLikeUrl,
  normalizeUrl,
  resolveQuery,
} from '@shared/browser-url';
import type { BrowserLibrarySnapshot } from '@shared/browser-library-types';

type Suggestion = {
  kind: 'url' | 'search' | 'bookmark' | 'history';
  url: string;
  title: string;
  subtitle: string;
};
function suggestionsFor(
  input: string,
  library: BrowserLibrarySnapshot,
): Suggestion[] {
  const query = input.trim();
  const lower = query.toLowerCase();
  const matches = (entry: { url: string; title: string }) =>
    !lower || `${entry.title} ${entry.url}`.toLowerCase().includes(lower);
  const bookmarks: Suggestion[] = library.bookmarks
    .filter(matches)
    .map((entry) => ({
      kind: 'bookmark',
      url: entry.url,
      title: entry.title,
      subtitle: entry.url,
    }));
  const seen = new Set(bookmarks.map((entry) => entry.url));
  const history: Suggestion[] = library.history
    .filter(matches)
    .filter((entry) => !seen.has(entry.url))
    .map((entry) => ({
      kind: 'history',
      url: entry.url,
      title: entry.title,
      subtitle: entry.url,
    }));
  if (!query) return [...bookmarks, ...history].slice(0, 7);
  const direct: Suggestion = looksLikeUrl(query)
    ? {
        kind: 'url',
        url: normalizeUrl(query),
        title: query,
        subtitle: '',
      }
    : {
        kind: 'search',
        url: browserSearchUrl(query, library.preferences.searchEngine),
        title: query,
        subtitle: '',
      };
  return [direct, ...bookmarks, ...history]
    .filter(
      (entry, index, all) =>
        all.findIndex((other) => other.url === entry.url) === index,
    )
    .slice(0, 8);
}

type Props = {
  url: string;
  library: BrowserLibrarySnapshot;
  bookmarked: boolean;
  onNavigate: (url: string) => void;
  onBookmark: () => void;
  onOpenChange: (open: boolean) => void;
};
export const BrowserOmnibar = forwardRef<HTMLInputElement, Props>(
  function BrowserOmnibar(
    { url, library, bookmarked, onNavigate, onBookmark, onOpenChange },
    ref,
  ) {
    const { t } = useTranslation('chat');
    const [value, setValue] = useState(isBrowserNewTab(url) ? '' : url);
    const [focused, setFocused] = useState(false);
    const [dismissed, setDismissed] = useState(false);
    const [selected, setSelected] = useState(0);
    const listId = useId();
    const suggestions = useMemo(
      () => (focused && !dismissed ? suggestionsFor(value, library) : []),
      [focused, dismissed, value, library],
    );
    const open = suggestions.length > 0;
    // The list is portalled, like every other popup in the app: rendered in
    // place it would stack inside the dock panel, under a browser page that is
    // stacked above the whole app (a `<webview>` tab).
    const fieldRef = useRef<HTMLDivElement>(null);
    const [placement, setPlacement] = useState<DOMRect | null>(null);
    useLayoutEffect(() => {
      const field = fieldRef.current;
      if (!open || !field) return;
      const place = () => setPlacement(field.getBoundingClientRect());
      place();
      const observer = new ResizeObserver(place);
      observer.observe(field);
      window.addEventListener('resize', place);
      return () => {
        observer.disconnect();
        window.removeEventListener('resize', place);
      };
    }, [open]);
    useEffect(() => {
      if (!focused) setValue(isBrowserNewTab(url) ? '' : url);
    }, [url, focused]);
    useEffect(() => {
      onOpenChange(open);
      return () => onOpenChange(false);
    }, [open, onOpenChange]);
    useEffect(() => setSelected(0), [value]);
    const select = (next: string) => {
      setValue(isBrowserNewTab(next) ? '' : next);
      setDismissed(true);
      onNavigate(next);
    };
    const candidate = suggestions.find(
      (entry) => entry.kind === 'bookmark' || entry.kind === 'history',
    );
    const completion = candidate?.url.replace(/^https?:\/\//, '');
    const suffix =
      value.trim() && completion?.toLowerCase().startsWith(value.toLowerCase())
        ? completion.slice(value.length)
        : '';
    const SecurityIcon =
      focused || isBrowserNewTab(url)
        ? SearchIcon
        : url.startsWith('https:')
          ? LockIcon
          : GlobeIcon;
    return (
      <div ref={fieldRef} className="relative min-w-0 flex-1">
        <form
          onSubmit={(event) => {
            event.preventDefault();
            select(
              suggestions[selected]?.url ??
                resolveQuery(value, library.preferences.searchEngine),
            );
          }}
        >
          <div
            className={cn(
              'flex h-8 min-w-0 items-center gap-2 rounded-lg border border-transparent bg-muted/60 pl-2.5 pr-1 transition-colors',
              !focused && 'hover:bg-hover',
              focused && 'border-ring/40 bg-background ring-2 ring-ring/10',
            )}
          >
            <SecurityIcon
              className="h-3.5 w-3.5 shrink-0 text-muted-foreground"
              aria-hidden
            />
            <div className="relative min-w-0 flex-1">
              <input
                ref={ref}
                role="combobox"
                aria-label={t('browser_address_search')}
                aria-autocomplete="list"
                aria-expanded={open}
                aria-controls={open ? listId : undefined}
                aria-activedescendant={
                  open ? `${listId}-${selected}` : undefined
                }
                value={value}
                onChange={(event) => {
                  setValue(event.target.value);
                  setFocused(true);
                  setDismissed(false);
                }}
                onFocus={(event) => {
                  setFocused(true);
                  setDismissed(false);
                  event.currentTarget.select();
                }}
                onBlur={() => {
                  setFocused(false);
                  setDismissed(true);
                }}
                onKeyDown={(event) => {
                  if (event.nativeEvent.isComposing) return;
                  if (event.key === 'Escape') {
                    event.preventDefault();
                    setValue(isBrowserNewTab(url) ? '' : url);
                    setDismissed(true);
                    event.currentTarget.blur();
                  }
                  if (
                    open &&
                    (event.key === 'ArrowDown' || event.key === 'ArrowUp')
                  ) {
                    event.preventDefault();
                    setSelected(
                      (index) =>
                        (index +
                          (event.key === 'ArrowDown' ? 1 : -1) +
                          suggestions.length) %
                        suggestions.length,
                    );
                  }
                  if (
                    suffix &&
                    (event.key === 'Tab' || event.key === 'ArrowRight') &&
                    event.currentTarget.selectionStart === value.length
                  ) {
                    event.preventDefault();
                    setValue(value + suffix);
                  }
                  if (event.key === 'Enter') {
                    event.preventDefault();
                    select(
                      suggestions[selected]?.url ??
                        resolveQuery(value, library.preferences.searchEngine),
                    );
                    event.currentTarget.blur();
                  }
                }}
                placeholder={t('browser_search_or_url')}
                spellCheck={false}
                autoComplete="off"
                autoCorrect="off"
                autoCapitalize="off"
                className="relative z-10 block w-full min-w-0 bg-transparent py-1 text-xs text-foreground outline-hidden placeholder:text-muted-foreground selection:bg-primary/20"
              />
              {focused && suffix && (
                <span
                  aria-hidden
                  className="pointer-events-none absolute inset-0 flex items-center text-xs text-muted-foreground/60"
                >
                  <span className="invisible whitespace-pre">{value}</span>
                  {suffix}
                </span>
              )}
            </div>
            <button
              type="button"
              aria-label={
                bookmarked
                  ? t('browser_edit_bookmark')
                  : t('browser_bookmark_page')
              }
              title={
                bookmarked
                  ? t('browser_edit_bookmark')
                  : t('browser_bookmark_page')
              }
              disabled={isBrowserNewTab(url)}
              onClick={onBookmark}
              className="flex h-6 w-6 shrink-0 items-center justify-center rounded-md text-muted-foreground hover:bg-hover hover:text-foreground focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-30"
            >
              <StarIcon
                className={cn(
                  'h-3.5 w-3.5',
                  bookmarked && 'fill-primary text-primary',
                )}
                aria-hidden
              />
            </button>
          </div>
        </form>
        {open && placement && createPortal(
          <div
            className={cn(MENU_SURFACE_CLASS, 'fixed z-50 mt-1 overflow-hidden')}
            style={{ left: placement.left, top: placement.bottom, width: placement.width }}
          >
            {!value.trim() && (
              <div className="px-3 pb-1 pt-2 text-2xs font-medium uppercase tracking-wide text-muted-foreground">
                {t('browser_suggestions_heading')}
              </div>
            )}
            <ul
              id={listId}
              role="listbox"
              aria-label={t('browser_address_suggestions')}
              className="max-h-80 overflow-y-auto p-1"
            >
              {suggestions.map((entry, index) => {
                const Icon =
                  entry.kind === 'bookmark'
                    ? StarIcon
                    : entry.kind === 'history'
                      ? ClockIcon
                      : entry.kind === 'search'
                        ? SearchIcon
                        : GlobeIcon;
                return (
                  <li
                    id={`${listId}-${index}`}
                    key={`${entry.kind}-${entry.url}`}
                    role="option"
                    aria-selected={selected === index}
                    data-kind={entry.kind}
                    onMouseDown={(event) => event.preventDefault()}
                    onMouseEnter={() => setSelected(index)}
                    onClick={() => {
                      select(entry.url);
                      setFocused(false);
                    }}
                    className={cn(
                      'flex cursor-pointer items-center gap-2.5 rounded-md px-2 py-2 text-xs',
                      selected === index && 'state-selected',
                    )}
                  >
                    <Icon
                      className="h-3.5 w-3.5 shrink-0 text-muted-foreground"
                      aria-hidden
                    />
                    <div className="min-w-0 flex-1">
                      <div className="truncate font-medium">{entry.title}</div>
                      <div className="truncate text-2xs text-muted-foreground">
                        {entry.kind === 'url'
                          ? t('browser_go_address')
                          : entry.kind === 'search'
                            ? t('browser_search_with', {
                                engine:
                                  library.preferences.searchEngine ===
                                  'duckduckgo'
                                    ? 'DuckDuckGo'
                                    : library.preferences.searchEngine ===
                                        'bing'
                                      ? 'Bing'
                                      : 'Google',
                              })
                            : entry.subtitle}
                      </div>
                    </div>
                    <span className="text-2xs text-muted-foreground">
                      {entry.kind === 'bookmark'
                        ? t('browser_bookmark')
                        : entry.kind === 'history'
                          ? t('browser_history')
                          : ''}
                    </span>
                    {selected === index && (
                      <ArrowUpRightIcon
                        className="h-3 w-3 shrink-0 text-muted-foreground"
                        aria-hidden
                      />
                    )}
                  </li>
                );
              })}
            </ul>
          </div>,
          document.body,
        )}
      </div>
    );
  },
);
