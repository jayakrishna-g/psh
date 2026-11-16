/**
 * The Artifacts page's controls, in one quiet row: whose artifacts (yours or
 * the public gallery) as text tabs on the left, and on the right search
 * (opens in place), grid or list, and a filter menu with the kind (and how
 * many of each) and the sort order. An active kind filter shows as a chip by
 * the tabs, so the list never looks short for no visible reason.
 */

import { useEffect, useRef, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import {
  LayoutGridIcon,
  ListIcon,
  SearchIcon,
  SlidersHorizontalIcon,
  XIcon,
} from 'lucide-react';

import { cn } from '@/lib/utils';
import { Button } from '@/ui/button';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuLabel,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/ui/dropdown-menu';
import { Input } from '@/ui/input';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/ui/tooltip';
import { ARTIFACT_CATEGORY_ORDER } from '../artifact-kinds';
import type { LibraryFilter, LibrarySort, LibraryView } from './library-model';

export type LibraryScope = 'mine' | 'public';

const SORT_LABEL_KEYS: Record<LibrarySort, string> = {
  popular: 'artifacts_sort_popular',
  updated: 'artifacts_sort_updated',
  created: 'artifacts_sort_created',
  title: 'artifacts_sort_title',
};

type ArtifactsToolbarProps = {
  scope: LibraryScope;
  onScopeChange: (scope: LibraryScope) => void;
  filter: LibraryFilter;
  onFilterChange: (filter: LibraryFilter) => void;
  /** Matching artifacts per kind, for the filter menu; omitted while loading. */
  counts?: Record<LibraryFilter, number>;
  search: string;
  onSearchChange: (search: string) => void;
  /** The orders this scope offers. */
  sorts: readonly LibrarySort[];
  sort: LibrarySort;
  onSortChange: (sort: LibrarySort) => void;
  view: LibraryView;
  onViewChange: (view: LibraryView) => void;
};

function filterLabel(filter: LibraryFilter, t: (key: string) => string): string {
  return filter === 'all' ? t('artifacts_filter_all') : t(`artifact_category_${filter}`);
}

export function ArtifactsToolbar(props: ArtifactsToolbarProps) {
  const { t } = useTranslation('chat');
  const { counts } = props;
  const [searching, setSearching] = useState(props.search !== '');
  const searchInput = useRef<HTMLInputElement>(null);
  const showSearch = searching || props.search !== '';
  const scopes: Array<{ value: LibraryScope; label: string }> = [
    { value: 'mine', label: t('artifacts_scope_mine') },
    { value: 'public', label: t('artifacts_scope_public') },
  ];
  const nextView: LibraryView = props.view === 'grid' ? 'list' : 'grid';

  useEffect(() => {
    if (searching) searchInput.current?.focus();
  }, [searching]);

  return (
    <div className="flex min-h-9 flex-wrap items-center gap-x-3 gap-y-2">
      <div role="tablist" aria-label={t('artifacts_scope')} className="flex items-center gap-1">
        {scopes.map((scope) => {
          const selected = props.scope === scope.value;
          return (
            <button
              key={scope.value}
              type="button"
              role="tab"
              aria-selected={selected}
              onClick={() => props.onScopeChange(scope.value)}
              className={cn(
                'rounded-md px-2.5 py-1 text-sm transition-colors focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-ring',
                selected ? 'state-selected text-foreground' : 'text-muted-foreground hover:bg-hover hover:text-foreground',
              )}
            >
              {scope.label}
            </button>
          );
        })}
      </div>

      {props.filter !== 'all' && (
        <span className="inline-flex items-center gap-1 rounded-full border bg-background py-0.5 pl-2.5 pr-1 text-xs text-foreground">
          {filterLabel(props.filter, t)}
          <button
            type="button"
            onClick={() => props.onFilterChange('all')}
            aria-label={t('artifacts_clear_filters')}
            title={t('artifacts_clear_filters')}
            className="flex size-4 items-center justify-center rounded-full text-muted-foreground hover:bg-hover hover:text-foreground focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-ring"
          >
            <XIcon className="size-3" />
          </button>
        </span>
      )}

      <div className="ml-auto flex items-center gap-1">
        {showSearch ? (
          <div className="relative w-56">
            <SearchIcon className="pointer-events-none absolute left-2.5 top-1/2 size-3.5 -translate-y-1/2 text-muted-foreground" />
            <Input
              ref={searchInput}
              value={props.search}
              onChange={(event) => props.onSearchChange(event.target.value)}
              onBlur={() => {
                if (!props.search) setSearching(false);
              }}
              onKeyDown={(event) => {
                if (event.key !== 'Escape') return;
                event.preventDefault();
                props.onSearchChange('');
                setSearching(false);
              }}
              placeholder={t('artifacts_search')}
              aria-label={t('artifacts_search')}
              className="h-8 bg-background pl-8 pr-8 text-sm shadow-none"
            />
            {props.search && (
              <Button
                variant="ghost"
                size="icon-xs"
                className="absolute right-1 top-1/2 -translate-y-1/2"
                onClick={() => {
                  props.onSearchChange('');
                  searchInput.current?.focus();
                }}
                aria-label={t('artifacts_search_clear')}
                title={t('artifacts_search_clear')}
              >
                <XIcon size="1em" />
              </Button>
            )}
          </div>
        ) : (
          <IconAction label={t('artifacts_search')} onClick={() => setSearching(true)}>
            <SearchIcon size="1em" />
          </IconAction>
        )}

        <IconAction
          label={t(nextView === 'grid' ? 'artifacts_view_grid' : 'artifacts_view_list')}
          onClick={() => props.onViewChange(nextView)}
        >
          {nextView === 'grid' ? <LayoutGridIcon size="1em" /> : <ListIcon size="1em" />}
        </IconAction>

        <DropdownMenu>
          <Tooltip>
            <TooltipTrigger
              render={
                <DropdownMenuTrigger
                  render={
                    <Button
                      variant="ghost"
                      size="icon-sm"
                      aria-label={t('artifacts_filter')}
                      className={cn('text-muted-foreground hover:text-foreground', props.filter !== 'all' && 'text-foreground')}
                    />
                  }
                />
              }
            >
              <SlidersHorizontalIcon size="1em" />
            </TooltipTrigger>
            <TooltipContent>{t('artifacts_filter')}</TooltipContent>
          </Tooltip>
          <DropdownMenuContent align="end" className="w-56">
            <DropdownMenuLabel className="text-xs font-medium text-muted-foreground">{t('artifacts_filter')}</DropdownMenuLabel>
            <DropdownMenuRadioGroup value={props.filter} onValueChange={(value) => props.onFilterChange(value as LibraryFilter)}>
              {(['all', ...ARTIFACT_CATEGORY_ORDER] as LibraryFilter[]).map((filter) => (
                <DropdownMenuRadioItem key={filter} value={filter} className="text-sm">
                  <span className="flex-1">{filterLabel(filter, t)}</span>
                  {counts && <span className="text-xs tabular-nums text-muted-foreground">{counts[filter]}</span>}
                </DropdownMenuRadioItem>
              ))}
            </DropdownMenuRadioGroup>
            <DropdownMenuSeparator />
            <DropdownMenuLabel className="text-xs font-medium text-muted-foreground">{t('artifacts_sort')}</DropdownMenuLabel>
            <DropdownMenuRadioGroup value={props.sort} onValueChange={(value) => props.onSortChange(value as LibrarySort)}>
              {props.sorts.map((sort) => (
                <DropdownMenuRadioItem key={sort} value={sort} className="text-sm">
                  {t(SORT_LABEL_KEYS[sort])}
                </DropdownMenuRadioItem>
              ))}
            </DropdownMenuRadioGroup>
          </DropdownMenuContent>
        </DropdownMenu>
      </div>
    </div>
  );
}

function IconAction({ label, onClick, children }: { label: string; onClick: () => void; children: ReactNode }) {
  return (
    <Tooltip>
      <TooltipTrigger render={<Button variant="ghost" size="icon-sm" aria-label={label} onClick={onClick} className="text-muted-foreground hover:text-foreground" />}>
        {children}
      </TooltipTrigger>
      <TooltipContent>{label}</TooltipContent>
    </Tooltip>
  );
}
