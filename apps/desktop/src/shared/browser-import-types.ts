export type BrowserImportSelection = { bookmarks: boolean; history: boolean };
export type BrowserImportProfile = {
  id: string;
  browser: string;
  name: string;
  bookmarks: boolean;
  history: boolean;
};
export type BrowserImportData = {
  bookmarks: Array<{ url: string; title?: string; createdAt?: number }>;
  history: Array<{
    url: string;
    title?: string;
    lastVisited: number;
    visitCount?: number;
  }>;
  skipped: number;
};
export type BrowserImportSummary = {
  bookmarksAdded: number;
  historyAdded: number;
  historyUpdated: number;
  duplicates: number;
  skipped: number;
  historyOmitted: number;
};
export type BrowserImportPreview = {
  token: string;
  source: string;
  bookmarks: number;
  history: number;
  skipped: number;
};
export type BrowserImportRequest = BrowserImportSelection &
  ({ source: 'profile'; profileId: string } | { source: 'file' });
