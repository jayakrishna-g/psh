/**
 * What the Artifacts page shows, given the user's choices: which artifacts
 * match the category and search, in what order, how many each category
 * holds, and (sorted by recency) which date section each falls in.
 *
 * Pure (no React, no aliases) so node:test can import it directly.
 */

import type { ArtifactKind } from 'cairnly-runtime-bindings/types';

import { ARTIFACT_CATEGORIES, ARTIFACT_CATEGORY_ORDER, type ArtifactCategory } from '../artifact-kinds';

export type LibraryFilter = 'all' | ArtifactCategory;
export type LibrarySort = 'popular' | 'updated' | 'created' | 'title';
export type LibraryView = 'grid' | 'list';
export const LIBRARY_SORTS: readonly LibrarySort[] = ['updated', 'created', 'title'];
/**
 * The public gallery also sorts by popularity, its default: the order the web
 * client answers in (likes minus dislikes, plus copies; newest among equals).
 */
export const PUBLIC_SORTS: readonly LibrarySort[] = ['popular', 'updated', 'created', 'title'];

/** What the page needs from an artifact, mine or public. */
export type LibraryItem = {
  kind: ArtifactKind;
  title: string;
  updatedAt: string;
  createdAt: string;
  /** Other text the search matches: project, chat, owner, file. */
  searchText: ReadonlyArray<string | null | undefined>;
};

export function inCategory(kind: ArtifactKind, filter: LibraryFilter): boolean {
  return filter === 'all' || ARTIFACT_CATEGORIES[filter].kinds.includes(kind);
}

/** Every word of the query appears in the title or the other text, ignoring case. */
export function matchesQuery(item: LibraryItem, query: string): boolean {
  const words = query.toLowerCase().split(/\s+/).filter(Boolean);
  if (words.length === 0) return true;
  const haystack = [item.title, ...item.searchText].filter(Boolean).join('\n').toLowerCase();
  return words.every((word) => haystack.includes(word));
}

/** How many of the items (already search-matched) each category holds, and all of them. */
export function categoryCounts(items: readonly LibraryItem[]): Record<LibraryFilter, number> {
  const counts = { all: items.length } as Record<LibraryFilter, number>;
  for (const category of ARTIFACT_CATEGORY_ORDER) {
    counts[category] = items.filter((item) => inCategory(item.kind, category)).length;
  }
  return counts;
}

function time(value: string): number {
  const parsed = Date.parse(value);
  return Number.isNaN(parsed) ? 0 : parsed;
}

/** `popular` keeps the order given: the web client ranks the gallery, this page only shows it. */
export function sortItems<T extends LibraryItem>(items: readonly T[], sort: LibrarySort, locale?: string): T[] {
  const sorted = [...items];
  if (sort === 'popular') return sorted;
  if (sort === 'title') {
    const collator = new Intl.Collator(locale, { sensitivity: 'base', numeric: true });
    sorted.sort((a, b) => collator.compare(a.title, b.title));
  } else {
    const key = sort === 'updated' ? 'updatedAt' : 'createdAt';
    sorted.sort((a, b) => time(b[key]) - time(a[key]));
  }
  return sorted;
}

/** A date section of the library: today, yesterday, a recent day, or a month. */
export type DateSection<T> = {
  key: string;
  /** Set for today and yesterday, which the page words in the app's language. */
  relative?: 'today' | 'yesterday';
  /** The section's date in the viewer's locale ("Oct 7", "September", "September 2025"). */
  label: string;
  items: T[];
};

const DAY = 24 * 60 * 60 * 1000;

/** Which section a timestamp falls in, by the viewer's local calendar. */
function sectionOf(at: number, now: Date, locale?: string): Omit<DateSection<never>, 'items'> {
  const startOfToday = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  const date = new Date(at);
  if (at >= startOfToday) return { key: 'today', relative: 'today', label: '' };
  if (at >= startOfToday - DAY) return { key: 'yesterday', relative: 'yesterday', label: '' };
  if (at >= startOfToday - 6 * DAY) {
    const key = `day:${date.getFullYear()}-${date.getMonth()}-${date.getDate()}`;
    return { key, label: new Intl.DateTimeFormat(locale, { month: 'short', day: 'numeric' }).format(date) };
  }
  const sameYear = date.getFullYear() === now.getFullYear();
  return {
    key: `month:${date.getFullYear()}-${date.getMonth()}`,
    label: new Intl.DateTimeFormat(locale, sameYear ? { month: 'long' } : { month: 'long', year: 'numeric' }).format(date),
  };
}

/**
 * Items (sorted newest first) split into date sections, in order: today,
 * yesterday, each of the other days this past week, then each month.
 * `field` is the date the sort uses.
 */
export function dateSections<T extends LibraryItem>(
  items: readonly T[],
  field: 'updatedAt' | 'createdAt',
  now: Date,
  locale?: string,
): DateSection<T>[] {
  const sections: DateSection<T>[] = [];
  for (const item of items) {
    const section = sectionOf(time(item[field]), now, locale);
    const last = sections.at(-1);
    if (last?.key === section.key) last.items.push(item);
    else sections.push({ ...section, items: [item] });
  }
  return sections;
}
