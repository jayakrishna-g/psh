export type DesktopProfileUser = {
  id: string;
  username?: string | null;
  email?: string | null;
  name?: string | null;
  display_name?: string | null;
  avatar_url?: string | null;
  roles?: string[];
  team_id?: string | null;
  profile?: Record<string, unknown>;
  preferences?: Record<string, unknown>;
  created_at?: string | null;
  updated_at?: string | null;
};

export type DesktopUsageMetricsStatus =
  | 'ready'
  | 'unauthenticated'
  | 'error';

export type DesktopUsageTotals = {
  chats: number | null;
  turns: number | null;
  workspaces: number | null;
  totalTokens: number | null;
  activeDays: number | null;
};

export type DesktopDailyUsage = {
  date: string;
  totalTokens: number;
  chatCount: number;
  turnCount: number;
};

export type DesktopTopModel = {
  model: string;
  chatCount: number;
  totalTokens: number | null;
};

export type DesktopUsageMetrics = {
  source: 'local_runtime';
  status: DesktopUsageMetricsStatus;
  periodDays: number;
  from: string;
  to: string;
  generatedAt: string | null;
  totals: DesktopUsageTotals;
  topModel: DesktopTopModel | null;
  dailyUsage: DesktopDailyUsage[];
  error?: string;
};

export type DesktopProfile = {
  user: DesktopProfileUser | null;
  usage: DesktopUsageMetrics;
};

export type ChromeCookieImportStatus =
  | 'success'
  | 'partial'
  | 'unsupported'
  | 'not_found'
  | 'error';

export type ChromeCookieImportResult = {
  ok: boolean;
  status: ChromeCookieImportStatus;
  source: 'chrome';
  imported: number;
  skipped: number;
  failed: number;
  profilePath?: string;
  error?: string;
};

/**
 * Whether Chrome's cookie jar can be imported on this OS.
 *
 * Windows is excluded. Since Chrome 127 its jar is App-Bound Encrypted, and
 * unwrapping that needs COM elevation or injection into Chrome itself —
 * neither of which a signed, notarized app can do. The import would therefore
 * return nothing for all but the rare user on an old Chrome or a Chromium fork,
 * so offering it there is worse than not offering it at all. The decryption
 * code keeps its Windows path (see `chrome-cookie-crypto`) for those cases and
 * for whenever a supported route appears; this only governs what we advertise.
 */
export function isChromeCookieImportSupported(platform: string): boolean {
  return platform === 'darwin' || platform === 'linux';
}

/** Whether the browser's one-time "import Chrome cookies" banner should show. */
export type BrowserCookieImportState = {
  imported: boolean;
  dismissed: boolean;
};
