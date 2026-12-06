import type { ChatContextBreakdown, ChatContextCategoryId } from 'cairnly-runtime-bindings/api';

export type ContextRowId = ChatContextCategoryId | 'autocompact_buffer' | 'free_space';

export type ContextRow = {
  id: ContextRowId;
  tokens: number;
  /** Share of the context window, 0–1; null without a window. */
  share: number | null;
  /** Tools in a tool category. */
  count?: number | null;
};

/** Input served from the provider's prompt cache, and the input it was part of. */
export type CacheRow = {
  id: 'last_request' | 'chat';
  cached: number;
  input: number;
  share: number;
};

export type ContextBreakdownView = {
  usedTokens: number;
  window: number | null;
  usedShare: number | null;
  /** What fills the context, largest kinds first as the runtime lists them. */
  rows: ContextRow[];
  /** The space above the auto-compact point, then what is left below it. */
  reserveRows: ContextRow[];
  /** Tokens left before automatic compaction; null when it is not known. */
  untilAutoCompact: number | null;
  mcpServers: { server: string; tools: number; tokens: number }[];
  mcpToolCount: number;
  /** False until the runtime measured a request: only the total is known. */
  measured: boolean;
  /** The last request's cache, then the whole chat's; each only when known. */
  cacheRows: CacheRow[];
};

const ORDER: ChatContextCategoryId[] = [
  'messages',
  'system_tools',
  'mcp_tools',
  'memory',
  'system_prompt',
  'skills',
  'mcp_instructions',
];

/**
 * The context panel's rows from the runtime's breakdown, or, before it
 * arrives, from the ring's own total.
 */
export function buildContextBreakdownView(
  breakdown: ChatContextBreakdown | null | undefined,
  fallback: { tokens: number | null; window: number | null },
  chat: { inputTokens: number | null; cachedTokens: number | null } = { inputTokens: null, cachedTokens: null },
): ContextBreakdownView {
  const window = positive(breakdown?.context_window) ?? positive(fallback.window);
  const usedTokens = breakdown ? Math.max(0, breakdown.used_tokens) : Math.max(0, fallback.tokens ?? 0);
  const share = (tokens: number) => (window ? tokens / window : null);
  const categories = breakdown?.categories?.length
    ? breakdown.categories
    : [{ id: 'messages' as const, tokens: usedTokens }];
  const rows = ORDER.flatMap((id) => {
    const category = categories.find((row) => row.id === id);
    if (!category || (category.tokens <= 0 && id !== 'messages')) return [];
    return [{ id, tokens: category.tokens, share: share(category.tokens), count: category.count ?? null }];
  });

  const autoCompact = positive(breakdown?.auto_compact_tokens);
  const reserveRows: ContextRow[] = [];
  if (window) {
    const buffer = autoCompact ? Math.max(0, window - autoCompact) : 0;
    if (buffer > 0) reserveRows.push({ id: 'autocompact_buffer', tokens: buffer, share: share(buffer) });
    const free = Math.max(0, window - usedTokens - buffer);
    reserveRows.push({ id: 'free_space', tokens: free, share: share(free) });
  }

  const mcpServers = [...(breakdown?.mcp_servers ?? [])].sort((a, b) => b.tokens - a.tokens);
  return {
    usedTokens,
    window,
    usedShare: window ? Math.min(1, usedTokens / window) : null,
    rows,
    reserveRows,
    untilAutoCompact: autoCompact ? Math.max(0, autoCompact - usedTokens) : null,
    mcpServers,
    mcpToolCount: mcpServers.reduce((total, server) => total + server.tools, 0),
    measured: breakdown?.measured ?? false,
    cacheRows: [
      cacheRow('last_request', breakdown?.cached_tokens, breakdown?.request_tokens),
      cacheRow('chat', chat.cachedTokens, chat.inputTokens),
    ].filter((row): row is CacheRow => row != null),
  };
}

function cacheRow(id: CacheRow['id'], cached: number | null | undefined, input: number | null | undefined): CacheRow | null {
  const of = positive(input);
  if (of == null || typeof cached !== 'number' || !Number.isFinite(cached) || cached < 0) return null;
  const served = Math.min(cached, of);
  return { id, cached: served, input: of, share: served / of };
}

/** 627_500 → "627.5k", 1_000_000 → "1M": the panel's token figures. */
export function formatContextTokens(tokens: number): string {
  if (tokens >= 1_000_000) return `${trim(tokens / 1_000_000)}M`;
  if (tokens >= 1_000) return `${trim(tokens / 1_000)}k`;
  return `${Math.round(tokens)}`;
}

export function formatContextShare(share: number | null): string {
  if (share == null) return '—';
  return `${(share * 100).toFixed(1)}%`;
}

function trim(value: number): string {
  return value.toFixed(1).replace(/\.0$/, '');
}

function positive(value: number | null | undefined): number | null {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : null;
}
