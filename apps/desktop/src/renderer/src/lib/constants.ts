/**
 * Shared constants — stale times, gc times, intervals, pagination.
 * Mirrors the web client's config/constants.ts pattern.
 */

export const STALE_TIMES = {
  WORKSPACE_CHATS: 15_000,    // show cached rows while refreshing in background
  REMOTE_WORKSPACE_CHATS: 5 * 60_000,
  GIT_STATUS: 5_000,          // 5s
  GIT_DIFF: 10_000,           // 10s
  GIT_BRANCHES: 30_000,       // 30s
  GIT_BRANCH_INFO: 60_000,    // 60s
  WORKSPACES: 60_000,         // 60s
  AI_APPS: 30_000,            // 30s
  CATALOG: 60_000,            // 60s
  CHAT_RECORD: Infinity,      // loaded once per navigation via route loader
} as const;

/** GC times — how long unused query data stays in cache before being evicted. */
export const GC_TIMES = {
  NONE: 0,               // evict immediately (useful for high-frequency queries)
  SHORT: 30_000,         // 30s — git diffs, transient state
  MEDIUM: 2 * 60_000,    // 2m  — git branches, ai-apps
  LONG: 5 * 60_000,      // 5m  — workspaces, catalog (default RQ behaviour)
  REMOTE_WORKSPACE_CHATS: 30 * 60_000,
  FOREVER: Infinity,
} as const;


export const PAGINATION = {
  CHAT_PAGE_SIZE: 5,
} as const;
