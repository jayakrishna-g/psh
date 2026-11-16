import {
  emptyBrowserLibrary,
  type BrowserHistoryEntry,
  type BrowserLibrarySnapshot,
  type BrowserLibraryUpdate,
} from '../../../shared/browser-library-types.js';
import { randomUUID } from 'node:crypto';
import { looksLikeUrl, normalizeUrl } from '../../../shared/browser-url.js';
import type {
  BrowserImportData,
  BrowserImportSummary,
} from '../../../shared/browser-import-types.js';
type Persistence = {
  load: () => unknown;
  save: (data: BrowserLibrarySnapshot) => void;
};
const HISTORY_LIMIT = 5000;
const HISTORY_FLUSH_DELAY = 1000;
const HISTORY_RETRY_DELAY = 5000;

function pageUrl(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  try {
    const url = new URL(value);
    if (!['https:', 'http:', 'file:'].includes(url.protocol)) return null;
    url.username = '';
    url.password = '';
    return url.href;
  } catch {
    return null;
  }
}

function historyEntry(
  value: unknown,
): BrowserLibrarySnapshot['history'][number] | null {
  if (!value || typeof value !== 'object') return null;
  const item = value as Record<string, unknown>;
  const url = pageUrl(item.url);
  if (
    !url ||
    typeof item.lastVisited !== 'number' ||
    !Number.isFinite(item.lastVisited)
  )
    return null;
  return {
    url,
    title: typeof item.title === 'string' ? item.title.slice(0, 1000) : url,
    lastVisited: item.lastVisited,
    visitCount:
      typeof item.visitCount === 'number' && Number.isFinite(item.visitCount)
        ? Math.max(1, Math.floor(item.visitCount))
        : 1,
    favicon: typeof item.favicon === 'string' ? item.favicon : undefined,
  };
}

/** The main process owns the browser library, including visits made by hidden tabs. */
export class BrowserLibraryService {
  private data = emptyBrowserLibrary();
  private readonly pendingHistory = new Map<string, BrowserHistoryEntry>();
  private historyTimer: ReturnType<typeof setTimeout> | null = null;
  constructor(
    private readonly persistence: Persistence,
    private readonly changed: (data: BrowserLibrarySnapshot) => void = () => {},
    private readonly onHistoryError: (error: unknown) => void = (error) =>
      console.warn('Browser history could not be saved:', error),
  ) {
    const raw = persistence.load() as Partial<BrowserLibrarySnapshot> | null;
    if (!raw || raw.version !== 1) return;
    this.data.history = Array.isArray(raw.history)
      ? raw.history
          .map(historyEntry)
          .filter((item): item is NonNullable<typeof item> => Boolean(item))
          .slice(0, HISTORY_LIMIT)
      : [];
    this.data.bookmarks = Array.isArray(raw.bookmarks)
      ? raw.bookmarks
          .filter(
            (item) =>
              item &&
              typeof item.id === 'string' &&
              typeof item.title === 'string' &&
              pageUrl(item.url),
          )
          .map((item) => ({ ...item, url: pageUrl(item.url)! }))
      : [];
    this.data.legacyHistoryImported = raw.legacyHistoryImported === true;
    if (
      ['google', 'duckduckgo', 'bing'].includes(
        raw.preferences?.searchEngine ?? '',
      )
    )
      this.data.preferences.searchEngine = raw.preferences!.searchEngine;
  }
  snapshot(): BrowserLibrarySnapshot {
    if (!this.pendingHistory.size) return structuredClone(this.data);
    const history = [
      ...[...this.pendingHistory.values()].reverse(),
      ...this.data.history.filter(
        (entry) => !this.pendingHistory.has(entry.url),
      ),
    ]
      .sort((a, b) => b.lastVisited - a.lastVisited)
      .slice(0, HISTORY_LIMIT);
    return structuredClone({ ...this.data, history });
  }

  private commit(next: BrowserLibrarySnapshot): BrowserLibrarySnapshot {
    next.history.sort((a, b) => b.lastVisited - a.lastVisited);
    next.history = next.history.slice(0, HISTORY_LIMIT);
    this.persistence.save(next);
    this.data = next;
    // Explicit edits include pending history in the same durable write. Clear
    // it only after success so a rejected edit cannot discard queued visits.
    this.pendingHistory.clear();
    this.cancelHistoryTimer();
    const snapshot = this.snapshot();
    this.changed(snapshot);
    return snapshot;
  }

  update(request: BrowserLibraryUpdate): BrowserLibrarySnapshot {
    const next = this.snapshot();
    switch (request.type) {
      case 'saveBookmark': {
        const url = pageUrl(
          looksLikeUrl(request.url) ? normalizeUrl(request.url) : request.url,
        );
        if (!url) throw new Error('Enter a valid website address.');
        const previous = next.bookmarks.find((item) =>
          request.id ? item.id === request.id : item.url === url,
        );
        if (request.id && !previous)
          throw new Error('This bookmark was removed.');
        const now = Date.now();
        const bookmark = {
          ...previous,
          id: previous?.id ?? randomUUID(),
          url,
          title:
            typeof request.title === 'string'
              ? request.title.trim().slice(0, 1000) || url
              : url,
          createdAt: previous?.createdAt ?? now,
          updatedAt: now,
        };
        next.bookmarks = next.bookmarks.filter(
          (item) => item.id !== bookmark.id,
        );
        next.bookmarks.push(bookmark);
        break;
      }
      case 'removeBookmark':
        next.bookmarks = next.bookmarks.filter(
          (item) => item.id !== request.id,
        );
        break;
      case 'removeHistory':
        next.history = next.history.filter((item) => item.url !== request.url);
        break;
      case 'clearHistory':
        next.history = [];
        break;
      case 'preferences':
        if (request.searchEngine !== undefined) {
          if (!['google', 'duckduckgo', 'bing'].includes(request.searchEngine))
            throw new Error('Unknown search engine.');
          next.preferences.searchEngine = request.searchEngine;
        }
        break;
      case 'importLegacyHistory':
        if (next.legacyHistoryImported) return next;
        for (const value of Array.isArray(request.entries)
          ? request.entries
          : []) {
          const item = historyEntry(value);
          if (
            item &&
            !next.history.some((existing) => existing.url === item.url)
          )
            next.history.push(item);
        }
        next.legacyHistoryImported = true;
        break;
      default:
        throw new Error('Unknown browser library action.');
    }
    return this.commit(next);
  }

  recordVisit(value: string, title?: string): void {
    const url = pageUrl(value);
    if (!url) return;
    const previous =
      this.pendingHistory.get(url) ??
      this.data.history.find((item) => item.url === url);
    this.queueHistory({
      ...previous,
      url,
      title: title?.trim().slice(0, 1000) || previous?.title || url,
      lastVisited: Date.now(),
      visitCount: (previous?.visitCount ?? 0) + 1,
    });
  }

  mergeImport(data: BrowserImportData): BrowserImportSummary {
    const next = this.snapshot();
    const summary: BrowserImportSummary = {
      bookmarksAdded: 0,
      historyAdded: 0,
      historyUpdated: 0,
      duplicates: 0,
      skipped: data.skipped,
      historyOmitted: 0,
    };
    const bookmarks = new Map(next.bookmarks.map((item) => [item.url, item]));
    const history = new Map(next.history.map((item) => [item.url, item]));
    const addedHistory = new Set<string>();
    const updatedHistory = new Set<string>();
    const now = Date.now();
    for (const value of data.bookmarks) {
      const url = pageUrl(value.url);
      if (!url) {
        summary.skipped++;
        continue;
      }
      if (bookmarks.has(url)) {
        summary.duplicates++;
        continue;
      }
      bookmarks.set(url, {
        id: randomUUID(),
        url,
        title: value.title?.trim().slice(0, 1000) || url,
        createdAt:
          value.createdAt &&
          Number.isFinite(value.createdAt) &&
          value.createdAt > 0 &&
          value.createdAt <= now
            ? value.createdAt
            : now,
        updatedAt: now,
      });
      summary.bookmarksAdded++;
    }
    for (const value of data.history) {
      const url = pageUrl(value.url);
      if (
        !url ||
        !Number.isFinite(value.lastVisited) ||
        value.lastVisited <= 0 ||
        value.lastVisited > now + 300000
      ) {
        summary.skipped++;
        continue;
      }
      const previous = history.get(url);
      const entry = {
        url,
        title: value.title?.trim().slice(0, 1000) || url,
        lastVisited: value.lastVisited,
        visitCount:
          Number.isSafeInteger(value.visitCount) && value.visitCount! > 0
            ? value.visitCount!
            : 1,
      };
      if (!previous) {
        history.set(url, entry);
        addedHistory.add(url);
      } else {
        const newer = entry.lastVisited > previous.lastVisited;
        const count = Math.max(previous.visitCount, entry.visitCount);
        if (newer || count !== previous.visitCount) {
          history.set(url, {
            ...previous,
            ...(newer
              ? { title: entry.title, lastVisited: entry.lastVisited }
              : {}),
            visitCount: count,
          });
          if (!addedHistory.has(url)) updatedHistory.add(url);
        } else summary.duplicates++;
      }
    }
    next.bookmarks = [...bookmarks.values()];
    next.history = [...history.values()]
      .sort((a, b) => b.lastVisited - a.lastVisited)
      .slice(0, HISTORY_LIMIT);
    const retained = new Set(next.history.map((item) => item.url));
    summary.historyAdded = [...addedHistory].filter((url) =>
      retained.has(url),
    ).length;
    summary.historyOmitted = addedHistory.size - summary.historyAdded;
    summary.historyUpdated = [...updatedHistory].filter((url) =>
      retained.has(url),
    ).length;
    this.commit(next);
    return summary;
  }

  updatePage(value: string, patch: { title?: string; favicon?: string }): void {
    const url = pageUrl(value);
    if (!url) return;
    const entry =
      this.pendingHistory.get(url) ??
      this.data.history.find((item) => item.url === url);
    if (!entry) return;
    const title = patch.title?.trim().slice(0, 1000);
    if (
      (!title || title === entry.title) &&
      (!patch.favicon || patch.favicon === entry.favicon)
    )
      return;
    this.queueHistory({
      ...entry,
      ...(title ? { title } : {}),
      ...(patch.favicon ? { favicon: patch.favicon } : {}),
    });
  }

  /** Drain automatic history before coordinated quit or an explicit checkpoint. */
  flush(): boolean {
    this.cancelHistoryTimer();
    if (!this.pendingHistory.size) return true;
    try {
      this.commit(this.snapshot());
      return true;
    } catch (error) {
      // Keep the live batch for retry; native navigation must remain usable
      // even when automatic history cannot be persisted.
      this.onHistoryError(error);
      this.scheduleHistoryFlush(HISTORY_RETRY_DELAY);
      return false;
    }
  }

  dispose(): void {
    try {
      this.flush();
    } finally {
      this.cancelHistoryTimer();
    }
  }

  private queueHistory(entry: BrowserHistoryEntry): void {
    // Native events update only their URL. Clone/sort, disk I/O and renderer
    // publication happen once per batch rather than once per metadata event.
    this.pendingHistory.delete(entry.url);
    this.pendingHistory.set(entry.url, entry);
    if (this.pendingHistory.size > HISTORY_LIMIT) {
      let oldest: BrowserHistoryEntry | undefined;
      for (const pending of this.pendingHistory.values()) {
        if (!oldest || pending.lastVisited < oldest.lastVisited)
          oldest = pending;
      }
      if (oldest) this.pendingHistory.delete(oldest.url);
    }
    this.scheduleHistoryFlush();
  }

  private scheduleHistoryFlush(delay = HISTORY_FLUSH_DELAY): void {
    if (this.historyTimer || !this.pendingHistory.size) return;
    this.historyTimer = setTimeout(() => {
      this.historyTimer = null;
      this.flush();
    }, delay);
    this.historyTimer.unref();
  }

  private cancelHistoryTimer(): void {
    if (this.historyTimer) clearTimeout(this.historyTimer);
    this.historyTimer = null;
  }
}
