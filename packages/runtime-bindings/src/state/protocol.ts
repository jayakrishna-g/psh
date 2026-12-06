/**
 * Protocol types — transport-agnostic message types for client ↔ host communication.
 *
 * Used by VS Code extension (postMessage), desktop client (Electron IPC),
 * and any future client that needs a host↔renderer message protocol.
 */
import type {
  AuthUser,
  ChatSummary,
  ChatUsageSummary,
  ComposerPreferences,
  ModelInfo,
  ResolveComposerPayload,
  SkillInfo,
  RuntimeStreamEvent,
  StoreLlm,
  StoreMcpServer,
  UiLine,
  WorkspaceSummary,
} from '../core/types.js';
import type { StructuredMessage, SubAgentTask } from '../chat/structured.js';
import type { OpenChat } from '../chat/tabs.js';
import type { ApprovalDecisionWire, QuestionDecisionWire } from '../streaming-core/socket.js';
import type { PendingApproval } from '../streaming-core/stream-manager.js';
import { WORKSPACE_HISTORY_PAGE_SIZE } from '../chat/chat-history.js';

export type RuntimeStatus = 'starting' | 'ready' | 'updating' | 'error';

export type WorkspaceFileSuggestion = {
  path: string;
  label: string;
  kind: 'file' | 'directory';
};

export type RuntimePanelViewId =
  | 'todos'
  | 'plans'
  | 'delegated'
  | 'memory'
  | 'skills'
  | 'mcp'
  | 'catalog';

/**
 * Canonical app-lifecycle phase, replacing the historical mix of
 * ``runtimeStatus``/``runtimeError``/``runtimeUrl``/``user`` fields.
 *
 * Invariant (enforced by the orchestrator): the older flat fields on
 * ``ClientViewState`` are derived projections of this single source of truth.
 * Concretely:
 *
 *   • ``runtimeUrl`` is set ⇔ ``lifecycle.phase === 'ready'``.
 *   • ``runtimeError`` is set ⇔ ``lifecycle.phase === 'error'``.
 *   • ``runtimeStatus === 'starting'`` ⇔ ``lifecycle.phase === 'bootstrapping'``.
 *
 * New code should branch on ``lifecycle.phase`` only. The flat fields are
 * kept as ergonomic shortcuts for legacy consumers and will be migrated
 * over time.
 */
export type AppLifecycleState =
  /** First-run setup (downloads, Python install, runtime install). */
  | { phase: 'onboarding' }
  /** Runtime daemon is starting / attaching. */
  | { phase: 'bootstrapping'; substep: 'install' | 'start' | 'attach'; attempt: number }
  /** Runtime is reachable; the local profile has not been loaded yet. */
  | { phase: 'authenticating'; substep: 'opening_browser' | 'waiting' | 'finalizing' }
  /** Steady state: runtime ready and the local profile loaded. */
  | { phase: 'ready'; userId: string; runtimeUrl: string }
  /** Non-recoverable failure with a structured recovery action. */
  | {
      phase: 'error';
      reason: string;
      retryable: boolean;
      /** Action id the renderer should pre-select (mapped through the IssueStore). */
      recoveryAction?:
        | 'runtime.restart'
        | 'runtime.repair'
        | 'runtime.rebuildDatabase'
        | 'app.reset'
        | 'auth.retry'
        | 'prereqs.retry';
    };

export type ClientViewState = {
  workspaces: WorkspaceSummary[];
  activeWorkspaceId: string | null;
  activeWorkspaceKind: 'local' | 'ssh' | null;
  workspaceLabel: string | null;
  workspacePath: string | null;
  workspaceRuntimeUrls: Record<string, string | null>;
  disconnectedRemoteWorkspaceIds: string[];
  /** Canonical lifecycle state — always defined, single source of truth. */
  lifecycle: AppLifecycleState;
  /**
   * Convenience projection of {@link lifecycle.phase}:
   *   • `'ready'` when phase is `'ready'`
   *   • `'starting'` when phase is `'bootstrapping'` or `'authenticating'`
   *   • `'error'` when phase is `'error'`
   *
   * Use whichever field is more ergonomic — they agree by construction
   * (the orchestrator's {@link deriveLifecycle} computes both from a
   * single state machine).
   */
  runtimeStatus: RuntimeStatus;
  /** Set iff `lifecycle.phase === 'ready'`. The C.1 stale-URL invariant. */
  runtimeUrl: string | null;
  /** Set iff `lifecycle.phase === 'error'`. */
  runtimeError: string | null;
  /**
   * The local user (from the runtime's local profile). Set whenever the
   * runtime is ready; it never depends on a Cairnly Cloud sign-in.
   */
  user: AuthUser | null;
  /** The connected Cairnly Cloud account, or null when not connected. */
  cloudAccount: AuthUser | null;
  /** Whether this build can connect to Cairnly Cloud at all. */
  cloudAvailable: boolean;
  chat: ChatSummary | null;
  chatUsage: ChatUsageSummary | null;
  recentChats: ChatSummary[];
  pinnedChats: ChatSummary[];
  chatBrowseQuery: string;
  chatBrowseScope: 'all' | 'workspace' | 'global';
  chatBrowseLimit: number;
  chatBrowseHasMore: boolean;
  resolved: ResolveComposerPayload | null;
  models: ModelInfo[];
  llms: StoreLlm[];
  mcpServers: StoreMcpServer[];
  installedSkills: SkillInfo[];
  lines: UiLine[];
  messages: StructuredMessage[];
  variantsByMessageId: Record<string, StructuredMessage[]>;
  subAgentTasks: Record<string, SubAgentTask>;
  pendingApproval: PendingApproval | null;
  streamingMessageId: string | null;
  isBusy: boolean;
  notice: string | null;
  openChats: OpenChat[];
  activeChatId: string | null;
  streamingChatIds: string[];
  streamingChatKeys: string[];
  workspaceFileSuggestions: WorkspaceFileSuggestion[];
};

export function createEmptyClientViewState(): ClientViewState {
  return {
    workspaces: [],
    activeWorkspaceId: null,
    activeWorkspaceKind: null,
    workspaceLabel: null,
    workspacePath: null,
    workspaceRuntimeUrls: {},
    disconnectedRemoteWorkspaceIds: [],
    lifecycle: { phase: 'bootstrapping', substep: 'install', attempt: 0 },
    runtimeStatus: 'starting',
    runtimeUrl: null,
    runtimeError: null,
    user: null,
    cloudAccount: null,
    cloudAvailable: false,
    chat: null,
    chatUsage: null,
    recentChats: [],
    pinnedChats: [],
    chatBrowseQuery: '',
    chatBrowseScope: 'workspace',
    chatBrowseLimit: WORKSPACE_HISTORY_PAGE_SIZE,
    chatBrowseHasMore: false,
    resolved: null,
    models: [],
    llms: [],
    mcpServers: [],
    installedSkills: [],
    lines: [],
    messages: [],
    variantsByMessageId: {},
    subAgentTasks: {},
    pendingApproval: null,
    streamingMessageId: null,
    isBusy: false,
    notice: null,
    openChats: [],
    activeChatId: null,
    streamingChatIds: [],
    streamingChatKeys: [],
    workspaceFileSuggestions: [],
  };
}

export type UiToHostMessage =
  | { type: 'ready' }
  | { type: 'submitPrompt'; prompt: string }
  | { type: 'login'; force?: boolean }
  | { type: 'logout' }
  | { type: 'verifyAuth' }
  | { type: 'newChat' }
  | { type: 'newChatWithPrompt'; prompt: string }
  | { type: 'openChat'; chatId: string }
  | { type: 'closeChat'; chatId: string }
  | { type: 'browseChats'; query: string; scope: 'all' | 'workspace' | 'global'; limit?: number }
  | { type: 'searchWorkspaceFiles'; query: string; limit?: number }
  | { type: 'openRuntimeView'; tab: RuntimePanelViewId }
  | { type: 'restartRuntime' }
  | { type: 'stopStreaming'; chatId?: string }
  | { type: 'setComposerPreferences'; composerPreferences: ComposerPreferences }
  | { type: 'retryMessage'; messageId: string; service?: string | null }
  | { type: 'editMessage'; messageId: string; content: string; service?: string | null }
  | { type: 'forkChatAtMessage'; messageId: string }
  | { type: 'loadVariants'; messageId: string }
  | { type: 'selectVariant'; messageId: string }
  | { type: 'renameChat'; chatId: string; title: string }
  | { type: 'pinChat'; chatId: string; pinned: boolean }
  | { type: 'archiveChat'; chatId: string }
  | {
      type: 'respondToApproval';
      chatId: string;
      requestId: string;
      decisions: Record<string, ApprovalDecisionWire>;
      answers?: Record<string, QuestionDecisionWire>;
    }
  | {
      type: 'respondToElicitation';
      chatId: string;
      elicitationId: string;
      action: 'accept' | 'decline' | 'cancel';
      content?: Record<string, unknown>;
    }
  | { type: 'openMcpApp'; resourceUri: string; serverAlias: string };

export type HostToUiMessage =
  | { type: 'initState'; state: ClientViewState }
  | { type: 'statePatch'; patch: Partial<ClientViewState> }
  | { type: 'streamEvent'; runtimeEvent: RuntimeStreamEvent; lines: UiLine[] }
  | { type: 'messageUpdate'; message: StructuredMessage }
  | { type: 'remoteWorkspaceDisconnected'; workspaceId: string; error?: string }
  // Ephemeral transport credentials belong to the trusted host/renderer
  // channel, never to persisted view state or diagnostic snapshots.
  | { type: 'runtimeConnection'; runtimeUrl: string | null; transportToken: string | null }
  | { type: 'prefillComposer'; prompt: string; focus?: boolean }
  | { type: 'selectRuntimePanelTab'; tab: RuntimePanelViewId }
  | { type: 'navigate'; to: string; reason?: string }
  | { type: 'error'; message: string };
