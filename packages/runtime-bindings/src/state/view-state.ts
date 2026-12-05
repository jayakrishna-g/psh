import {
  normalizeChatSummary,
  normalizeComposerPreferences,
} from '../runtime-api/api.js';
import {
  createEmptyClientViewState,
  type ClientViewState,
  type HostToUiMessage,
} from './protocol.js';
import { coerceWorkspaceHistoryLimit } from '../chat/chat-history.js';
import type { ChatSummary, ChatUsageSummary, ComposerPreferences } from '../core/types.js';

export { buildNextComposerPreferences } from '../composer/composer-preferences.js';

export type ClientViewStateInput =
  Partial<ClientViewState> & {
    session?: unknown;
  };

export type ClientViewStateEffect =
  | { type: 'navigate'; to: string; reason?: string }
  | { type: 'error'; message: string };

export type ClientViewStateReduction = {
  state: ClientViewState;
  changed: boolean;
  effect?: ClientViewStateEffect;
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return value != null && typeof value === 'object';
}

function normalizeChatSummaryForView(raw: unknown): ClientViewState['chat'] {
  if (!isRecord(raw)) return null;
  const chatId =
    typeof raw.chat_id === 'string'
      ? raw.chat_id
      : typeof raw.session_id === 'string'
        ? raw.session_id
        : null;
  if (!chatId) return null;

  const normalized = normalizeChatSummary({
    ...raw,
    chat_id: chatId,
    composer_preferences: normalizeComposerPreferences(
      isRecord(raw.composer_preferences)
        ? raw.composer_preferences as Partial<ComposerPreferences>
        : null,
    ),
  } as Partial<ChatSummary>);

  if (typeof raw.mcp_config_path === 'string' || raw.mcp_config_path === null) {
    normalized.mcp_config_path = raw.mcp_config_path;
  }
  if (typeof raw.instructions_path === 'string' || raw.instructions_path === null) {
    normalized.instructions_path = raw.instructions_path;
  }
  return normalized;
}

function normalizeChatList(raw: unknown, fallback: ChatSummary[]): ChatSummary[] {
  if (!Array.isArray(raw)) return fallback;
  return raw
    .map((chat) => normalizeChatSummaryForView(chat))
    .filter((chat): chat is ChatSummary => chat != null);
}

function normalizeOpenChats(raw: unknown, chat: ChatSummary | null, fallback: ClientViewState['openChats']) {
  if (Array.isArray(raw)) {
    return raw.filter(
      (tab): tab is { chatId: string; title: string } =>
        isRecord(tab) &&
        typeof tab.chatId === 'string' &&
        typeof tab.title === 'string',
    );
  }
  if (chat) {
    return [{ chatId: chat.chat_id, title: chat.title || chat.chat_id }];
  }
  return fallback;
}

function normalizeRuntimeStatus(value: unknown, fallback: ClientViewState['runtimeStatus']) {
  return value === 'starting' || value === 'ready' || value === 'updating' || value === 'error'
    ? value
    : fallback;
}

function normalizeNullableNumber(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function normalizeChatUsage(raw: unknown, fallback: ChatUsageSummary | null): ChatUsageSummary | null {
  if (!isRecord(raw)) return fallback;
  const inputTokens = normalizeNullableNumber(raw.input_tokens);
  const outputTokens = normalizeNullableNumber(raw.output_tokens);
  const totalTokens = normalizeNullableNumber(raw.total_tokens);
  const contextTokens = normalizeNullableNumber(raw.context_tokens);
  const contextWindow = normalizeNullableNumber(raw.context_window);
  const contextFraction = normalizeNullableNumber(raw.context_fraction);
  const compactThreshold = normalizeNullableNumber(raw.compact_threshold);
  const willCompact = typeof raw.will_compact === 'boolean' ? raw.will_compact : null;

  if (
    inputTokens == null &&
    outputTokens == null &&
    totalTokens == null &&
    contextTokens == null &&
    contextWindow == null &&
    contextFraction == null &&
    compactThreshold == null &&
    willCompact == null
  ) {
    return fallback;
  }

  const usage: ChatUsageSummary = {
    input_tokens: inputTokens ?? fallback?.input_tokens ?? 0,
    output_tokens: outputTokens ?? fallback?.output_tokens ?? 0,
    total_tokens: totalTokens ?? fallback?.total_tokens ?? 0,
    cache_read_tokens: normalizeNullableNumber(raw.cache_read_tokens) ?? fallback?.cache_read_tokens ?? 0,
    cache_write_tokens: normalizeNullableNumber(raw.cache_write_tokens) ?? fallback?.cache_write_tokens ?? 0,
  };
  if (contextTokens != null) usage.context_tokens = contextTokens;
  if (contextWindow != null) usage.context_window = contextWindow;
  if (contextFraction != null) usage.context_fraction = contextFraction;
  if (compactThreshold != null) usage.compact_threshold = compactThreshold;
  if (willCompact != null) usage.will_compact = willCompact;
  return usage;
}

function normalizeBrowseScope(value: unknown, fallback: ClientViewState['chatBrowseScope']) {
  return value === 'all' || value === 'global' || value === 'workspace'
    ? value
    : fallback;
}

function normalizeStringArray(raw: unknown, fallback: string[]): string[] {
  return Array.isArray(raw)
    ? raw.filter((value): value is string => typeof value === 'string')
    : fallback;
}

export function normalizeClientViewState(
  raw: ClientViewStateInput | null | undefined,
): ClientViewState {
  const defaults = createEmptyClientViewState();
  const candidate = raw ?? {};
  const chat = normalizeChatSummaryForView(candidate.chat ?? candidate.session);

  return {
    ...defaults,
    ...candidate,
    workspaces: Array.isArray(candidate.workspaces) ? candidate.workspaces : defaults.workspaces,
    activeWorkspaceId:
      typeof candidate.activeWorkspaceId === 'string' || candidate.activeWorkspaceId === null
        ? candidate.activeWorkspaceId
        : defaults.activeWorkspaceId,
    activeWorkspaceKind:
      candidate.activeWorkspaceKind === 'local' || candidate.activeWorkspaceKind === 'ssh' || candidate.activeWorkspaceKind === null
        ? candidate.activeWorkspaceKind
        : defaults.activeWorkspaceKind,
    workspaceLabel:
      typeof candidate.workspaceLabel === 'string' || candidate.workspaceLabel === null
        ? candidate.workspaceLabel
        : defaults.workspaceLabel,
    workspacePath:
      typeof candidate.workspacePath === 'string' || candidate.workspacePath === null
        ? candidate.workspacePath
        : defaults.workspacePath,
    workspaceRuntimeUrls:
      isRecord(candidate.workspaceRuntimeUrls)
        ? candidate.workspaceRuntimeUrls as ClientViewState['workspaceRuntimeUrls']
        : defaults.workspaceRuntimeUrls,
    disconnectedRemoteWorkspaceIds: normalizeStringArray(
      candidate.disconnectedRemoteWorkspaceIds,
      defaults.disconnectedRemoteWorkspaceIds,
    ),
    lifecycle: isRecord(candidate.lifecycle)
      ? candidate.lifecycle as ClientViewState['lifecycle']
      : defaults.lifecycle,
    runtimeStatus: normalizeRuntimeStatus(candidate.runtimeStatus, defaults.runtimeStatus),
    runtimeUrl:
      typeof candidate.runtimeUrl === 'string' || candidate.runtimeUrl === null
        ? candidate.runtimeUrl
        : defaults.runtimeUrl,
    runtimeError:
      typeof candidate.runtimeError === 'string' || candidate.runtimeError === null
        ? candidate.runtimeError
        : defaults.runtimeError,
    user: isRecord(candidate.user) || candidate.user === null
      ? candidate.user as ClientViewState['user']
      : defaults.user,
    cloudAccount: isRecord(candidate.cloudAccount) || candidate.cloudAccount === null
      ? candidate.cloudAccount as ClientViewState['cloudAccount']
      : defaults.cloudAccount,
    cloudAvailable: typeof candidate.cloudAvailable === 'boolean'
      ? candidate.cloudAvailable
      : defaults.cloudAvailable,
    chat,
    chatUsage: normalizeChatUsage(candidate.chatUsage, defaults.chatUsage),
    recentChats: normalizeChatList(candidate.recentChats, defaults.recentChats),
    pinnedChats: normalizeChatList(candidate.pinnedChats, defaults.pinnedChats),
    chatBrowseQuery:
      typeof candidate.chatBrowseQuery === 'string'
        ? candidate.chatBrowseQuery
        : defaults.chatBrowseQuery,
    chatBrowseScope: normalizeBrowseScope(candidate.chatBrowseScope, defaults.chatBrowseScope),
    chatBrowseLimit: coerceWorkspaceHistoryLimit(candidate.chatBrowseLimit, defaults.chatBrowseLimit),
    chatBrowseHasMore:
      typeof candidate.chatBrowseHasMore === 'boolean'
        ? candidate.chatBrowseHasMore
        : defaults.chatBrowseHasMore,
    resolved: isRecord(candidate.resolved) || candidate.resolved === null
      ? candidate.resolved as ClientViewState['resolved']
      : defaults.resolved,
    models: Array.isArray(candidate.models) ? candidate.models : defaults.models,
    llms: Array.isArray(candidate.llms) ? candidate.llms : defaults.llms,
    mcpServers: Array.isArray(candidate.mcpServers) ? candidate.mcpServers : defaults.mcpServers,
    installedSkills: Array.isArray(candidate.installedSkills)
      ? candidate.installedSkills
      : defaults.installedSkills,
    lines: Array.isArray(candidate.lines) ? candidate.lines : defaults.lines,
    messages: Array.isArray(candidate.messages) ? candidate.messages : defaults.messages,
    variantsByMessageId:
      isRecord(candidate.variantsByMessageId)
        ? candidate.variantsByMessageId as ClientViewState['variantsByMessageId']
        : defaults.variantsByMessageId,
    subAgentTasks:
      isRecord(candidate.subAgentTasks)
        ? candidate.subAgentTasks as ClientViewState['subAgentTasks']
        : defaults.subAgentTasks,
    pendingApproval:
      isRecord(candidate.pendingApproval) || candidate.pendingApproval === null
        ? candidate.pendingApproval as ClientViewState['pendingApproval']
        : defaults.pendingApproval,
    streamingMessageId:
      typeof candidate.streamingMessageId === 'string' || candidate.streamingMessageId === null
        ? candidate.streamingMessageId
        : defaults.streamingMessageId,
    isBusy: typeof candidate.isBusy === 'boolean' ? candidate.isBusy : defaults.isBusy,
    notice:
      typeof candidate.notice === 'string' || candidate.notice === null
        ? candidate.notice
        : defaults.notice,
    openChats: normalizeOpenChats(candidate.openChats, chat, defaults.openChats),
    activeChatId:
      typeof candidate.activeChatId === 'string'
        ? candidate.activeChatId
        : chat?.chat_id ?? defaults.activeChatId,
    streamingChatIds: normalizeStringArray(candidate.streamingChatIds, defaults.streamingChatIds),
    streamingChatKeys: normalizeStringArray(candidate.streamingChatKeys, defaults.streamingChatKeys),
    workspaceFileSuggestions: Array.isArray(candidate.workspaceFileSuggestions)
      ? candidate.workspaceFileSuggestions.filter((item) => (
          isRecord(item) &&
          typeof item.path === 'string' &&
          typeof item.label === 'string' &&
          (item.kind === 'file' || item.kind === 'directory')
        )) as ClientViewState['workspaceFileSuggestions']
      : defaults.workspaceFileSuggestions,
  };
}

export function reduceClientViewStateMessage(
  current: ClientViewState,
  message: HostToUiMessage,
): ClientViewStateReduction {
  if (message.type === 'initState') {
    return {
      state: normalizeClientViewState(message.state),
      changed: true,
    };
  }

  if (message.type === 'statePatch') {
    return {
      state: normalizeClientViewState({ ...current, ...message.patch }),
      changed: true,
    };
  }

  if (message.type === 'streamEvent') {
    return {
      state: normalizeClientViewState({ ...current, lines: message.lines }),
      changed: true,
    };
  }

  if (message.type === 'messageUpdate') {
    const existing = Array.isArray(current.messages) ? current.messages : [];
    const index = existing.findIndex((item) => item.id === message.message.id);
    const messages = index >= 0
      ? existing.map((item, itemIndex) => itemIndex === index ? message.message : item)
      : [...existing, message.message];
    return {
      state: normalizeClientViewState({ ...current, messages }),
      changed: true,
    };
  }

  if (message.type === 'remoteWorkspaceDisconnected') {
    const disconnectedRemoteWorkspaceIds = Array.from(new Set([
      ...current.disconnectedRemoteWorkspaceIds,
      message.workspaceId,
    ]));
    const workspaceRuntimeUrls = {
      ...current.workspaceRuntimeUrls,
      [message.workspaceId]: null,
    };
    return {
      state: normalizeClientViewState({
        ...current,
        disconnectedRemoteWorkspaceIds,
        workspaceRuntimeUrls,
      }),
      changed: true,
    };
  }

  if (message.type === 'navigate') {
    return {
      state: current,
      changed: false,
      effect: { type: 'navigate', to: message.to, reason: message.reason },
    };
  }

  if (message.type === 'error') {
    return {
      state: current,
      changed: false,
      effect: { type: 'error', message: message.message },
    };
  }

  return {
    state: current,
    changed: false,
  };
}

export type ClientViewStateStoreOptions = {
  initialState?: ClientViewStateInput | null;
  onNavigate?: (to: string, reason?: string) => void;
  onError?: (message: string) => void;
};

export class ClientViewStateStore {
  private state: ClientViewState;
  private readonly listeners = new Set<() => void>();
  private readonly onNavigate?: (to: string, reason?: string) => void;
  private readonly onError?: (message: string) => void;

  constructor(options: ClientViewStateStoreOptions = {}) {
    this.state = normalizeClientViewState(options.initialState);
    this.onNavigate = options.onNavigate;
    this.onError = options.onError;
  }

  subscribe = (callback: () => void): (() => void) => {
    this.listeners.add(callback);
    return () => {
      this.listeners.delete(callback);
    };
  };

  getSnapshot = (): ClientViewState => this.state;

  replace(next: ClientViewStateInput): void {
    this.state = normalizeClientViewState(next);
    this.emit();
  }

  patch(patch: ClientViewStateInput): void {
    this.state = normalizeClientViewState({ ...this.state, ...patch });
    this.emit();
  }

  applyMessage(message: HostToUiMessage): ClientViewStateReduction {
    const reduction = reduceClientViewStateMessage(this.state, message);
    if (reduction.effect?.type === 'navigate') {
      this.onNavigate?.(reduction.effect.to, reduction.effect.reason);
    } else if (reduction.effect?.type === 'error') {
      this.onError?.(reduction.effect.message);
    }
    if (reduction.changed) {
      this.state = reduction.state;
      this.emit();
    }
    return reduction;
  }

  private emit(): void {
    this.listeners.forEach((callback) => callback());
  }
}
