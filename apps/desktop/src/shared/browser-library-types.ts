export type BrowserSearchEngine = 'google' | 'duckduckgo' | 'bing';
export type BrowserBookmark = {
  id: string;
  url: string;
  title: string;
  createdAt: number;
  updatedAt: number;
  favicon?: string;
};
export type BrowserHistoryEntry = {
  url: string;
  title: string;
  lastVisited: number;
  visitCount: number;
  favicon?: string;
};
export type BrowserLibrarySnapshot = {
  version: 1;
  bookmarks: BrowserBookmark[];
  history: BrowserHistoryEntry[];
  preferences: { searchEngine: BrowserSearchEngine };
  legacyHistoryImported: boolean;
};
export type BrowserLibraryUpdate =
  | { type: 'saveBookmark'; id?: string; url: string; title: string }
  | { type: 'removeBookmark'; id: string }
  | { type: 'removeHistory'; url: string }
  | { type: 'clearHistory' }
  | {
      type: 'preferences';
      searchEngine?: BrowserSearchEngine;
    }
  | { type: 'importLegacyHistory'; entries: unknown[] };

export function emptyBrowserLibrary(): BrowserLibrarySnapshot {
  return {
    version: 1,
    bookmarks: [],
    history: [],
    preferences: { searchEngine: 'google' },
    legacyHistoryImported: false,
  };
}
