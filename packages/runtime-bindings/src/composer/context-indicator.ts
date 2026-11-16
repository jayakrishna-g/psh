import type { ChatSummary, ChatUsageSummary, ResolveComposerPayload, StoreLlm } from '../core/types.js';

export type ContextIndicatorTone = 'muted' | 'warning' | 'danger';

export type ContextIndicatorDetails = {
  shortLabel: string;
  exactLabel: string;
  contextLabel: string;
  percentLabel: string | null;
  ariaLabel: string;
};

export type ContextIndicatorModel = ContextIndicatorDetails & {
  tokens: number;
  limit: number | null;
  totalTokens: number;
  percent: number | null;
  tone: ContextIndicatorTone;
  title: string;
  willCompact: boolean | null;
};

export type ContextIndicatorInput = {
  contextTokens?: number | null;
  limit?: number | null;
  totalTokens?: number | null;
  willCompact?: boolean | null;
};

export type ChatContextIndicatorInput = {
  chat: Pick<ChatSummary, 'composer_preferences' | 'context_tokens_estimate' | 'cumulative_usage'> | null;
  usage?: ChatUsageSummary | null;
  resolved?: ResolveComposerPayload | null;
  llms?: readonly StoreLlm[];
};

function validTokenCount(value: unknown): number | null {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) return null;
  return Math.round(value);
}

function validTokenLimit(value: unknown): number | null {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) return null;
  return Math.round(value);
}

export function formatTokenCount(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
  if (n >= 10_000) return `${Math.round(n / 1_000)}k`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}k`;
  return `${n}`;
}

export function getContextIndicatorDetails(
  tokens: number,
  limit: number | null,
  pct: number | null = limit ? Math.min(1, Math.max(0, tokens / limit)) : null,
  totalTokens: number | null = null,
): ContextIndicatorDetails {
  const consumedTokens = totalTokens ?? 0;
  const shortLabel = limit
    ? `${formatTokenCount(tokens)} / ${formatTokenCount(limit)}`
    : formatTokenCount(tokens);
  const exactLabel = `${consumedTokens.toLocaleString()} total tokens consumed`;
  const contextLabel = limit
    ? `Active context: ${tokens.toLocaleString()} / ${limit.toLocaleString()} tokens`
    : `Active context: ${tokens.toLocaleString()} tokens`;
  const percentLabel = pct != null ? `${Math.round(pct * 100)}% of context window used` : null;
  const ariaLabel = limit
    ? `Token consumption: ${consumedTokens.toLocaleString()} total tokens consumed; active context: ${tokens.toLocaleString()} / ${limit.toLocaleString()} tokens${
        percentLabel ? ` (${percentLabel})` : ''
      }`
    : `Token consumption: ${consumedTokens.toLocaleString()} total tokens consumed; ${contextLabel}`;
  return { shortLabel, exactLabel, contextLabel, percentLabel, ariaLabel };
}

export function buildContextIndicatorModel({
  contextTokens,
  limit,
  totalTokens,
  willCompact,
}: ContextIndicatorInput): ContextIndicatorModel | null {
  const rawTokens = validTokenCount(contextTokens);
  const tokenLimit = validTokenLimit(limit);
  const rawTotalTokens = validTokenCount(totalTokens);
  if (rawTokens == null && tokenLimit == null && rawTotalTokens == null) return null;

  const tokens = rawTokens ?? 0;
  const consumedTokens = rawTotalTokens ?? 0;
  const percent = tokenLimit ? Math.min(1, Math.max(0, tokens / tokenLimit)) : null;
  const tone: ContextIndicatorTone =
    percent == null
      ? 'muted'
      : percent >= 0.85
        ? 'danger'
        : percent >= 0.6
          ? 'warning'
          : 'muted';
  const details = getContextIndicatorDetails(tokens, tokenLimit, percent, consumedTokens);
  return {
    ...details,
    tokens,
    limit: tokenLimit,
    totalTokens: consumedTokens,
    percent,
    tone,
    title: [details.exactLabel, details.contextLabel, details.percentLabel].filter(Boolean).join('\n'),
    willCompact: typeof willCompact === 'boolean' ? willCompact : null,
  };
}

export function resolveContextWindowForChat({
  chat,
  resolved = null,
  llms = [],
}: ChatContextIndicatorInput): number | null {
  const selectedLlmId = chat?.composer_preferences.llm_id ?? resolved?.selected_llm_id ?? null;
  const defaultLlmId = resolved?.default_llm_id ?? null;
  const selectedById = selectedLlmId ? llms.find((llm) => llm.llm_id === selectedLlmId) ?? null : null;
  const defaultById = defaultLlmId ? llms.find((llm) => llm.llm_id === defaultLlmId) ?? null : null;
  const candidateLlms = selectedLlmId
    ? [resolved?.selected_llm, selectedById]
    : [resolved?.default_llm, defaultById, resolved?.selected_llm];

  for (const llm of candidateLlms) {
    const limit = validTokenLimit(llm?.context_length);
    if (limit != null) return limit;
  }
  return null;
}

export function buildChatContextIndicatorModel(input: ChatContextIndicatorInput): ContextIndicatorModel | null {
  return buildContextIndicatorModel({
    contextTokens: input.usage?.context_tokens ?? input.chat?.context_tokens_estimate,
    limit: input.usage?.context_window ?? resolveContextWindowForChat(input),
    totalTokens: input.usage?.total_tokens ?? input.chat?.cumulative_usage?.total_tokens,
    willCompact: input.usage?.will_compact,
  });
}
