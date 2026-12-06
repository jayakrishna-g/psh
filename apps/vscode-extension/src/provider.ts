import * as vscode from 'vscode';

import {
  createLocalRuntimeCliAdapter,
  RuntimeManager,
} from 'cairnly-runtime-bindings/node';
import {
  ChatSocket,
  ResumableSession,
} from 'cairnly-runtime-bindings/streaming';
import {
  isRuntimeError,
  parseRuntimeUtilityCommand,
  resolveWorkspaceBinding,
  registerWorkspaceBinding,
  resolveValidLlmId,
  runRuntimeUtilityCommand,
  StructuredMessageBuilder as MessageBuilder,
  appendLine,
  applyRuntimeEventToLines,
  normalizeSubmittedPrompt,
  pendingApprovalFromEvent,
  TabManager,
  StreamManager,
  AuthManager,
  ChatOperations,
  fetchInstalledSkills,
  fetchMcpAppResource,
  applySubAgentEventToTasks,
  settleDanglingSubAgentTasks,
  sanitizeRuntimeDisplayText,
  submitChatTurn,
  coerceWorkspaceHistoryLimit,
  WORKSPACE_HISTORY_PAGE_SIZE,
  type ApprovalDecisionWire,
  type ChatSummary,
  type ChatUsageSummary,
  type ComposerPreferences,
  type QuestionDecisionWire,
  type RuntimeStreamEvent,
  type RuntimeUtilityCommand,
  type StructuredMessage,
  type WorkspaceBinding,
} from 'cairnly-runtime-bindings';

import {
  type HostToWebviewMessage,
  type RuntimePanelViewId,
  type SidebarViewState,
  type WebviewToHostMessage,
  type WorkspaceFileSuggestion,
  createEmptySidebarState,
} from '../shared/protocol.js';
import { WorkspaceChatStore } from './chatStore.js';
import type { CairnlyExtensionIds } from './extensionIds.js';
import { buildQuickPrompt, type QuickPromptKind } from './quickPrompts.js';
import { resolveRuntimeBootstrapOptions } from './runtimeBootstrap.js';
import { resolvePreferredWorkspaceFolder } from './workspace.js';
import { buildMcpAppPanelHtml } from './mcpAppPanel.js';

/* ─── Constants ─── */
const AUTO_TITLE_MAX_LENGTH = 80;
const AUTO_PREFERENCES: ComposerPreferences = {
  mode: null,
  llm_id: null,
  extra_tool_server_ids: [],
  disabled_mcp_server_ids: [],
};

type WebviewBootstrap =
  | { kind: 'sidebar' }
  | { kind: 'runtimePanel'; tab: RuntimePanelViewId };

const RUNTIME_PANEL_TITLES: Record<RuntimePanelViewId, string> = {
  todos: 'Todos',
  plans: 'Plans',
  delegated: 'Tasks',
  memory: 'Memory',
  skills: 'Skills',
  mcp: 'MCP',
  catalog: 'Marketplace',
};

function nonce(): string {
  return crypto.randomUUID().replace(/-/g, '').slice(0, 16);
}

function scriptJson(value: unknown): string {
  return JSON.stringify(value).replace(/</g, '\\u003c');
}

function runtimePanelTitle(tab: RuntimePanelViewId, titlePrefix: string): string {
  return `${titlePrefix}: ${RUNTIME_PANEL_TITLES[tab]}`;
}

function describeError(error: unknown): string {
  if (isRuntimeError(error)) {
    const requestId = error.request_id ? ` request_id=${error.request_id}` : '';
    return `${error.message} (status=${String(error.status)} code=${error.code}${requestId})`;
  }
  return error instanceof Error ? error.message : String(error);
}

function isChatNotFoundError(error: unknown): boolean {
  if (!isRuntimeError(error) || error.status !== 404) return false;
  const text = `${error.code} ${error.message}`.toLowerCase();
  return text.includes('not_found') || text.includes('not found') || text.includes('chat not found');
}

function finiteTokenCount(value: unknown): number | null {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) return null;
  return Math.round(value);
}

function chatUsageFromSummary(
  chat: ChatSummary | null,
  previous: ChatUsageSummary | null = null,
): ChatUsageSummary | null {
  if (!chat?.cumulative_usage && chat?.context_tokens_estimate == null) return null;
  const usage: ChatUsageSummary = {
    input_tokens: chat.cumulative_usage?.input_tokens ?? previous?.input_tokens ?? 0,
    output_tokens: chat.cumulative_usage?.output_tokens ?? previous?.output_tokens ?? 0,
    total_tokens: chat.cumulative_usage?.total_tokens ?? previous?.total_tokens ?? 0,
  };
  const contextTokens = finiteTokenCount(chat.context_tokens_estimate);
  if (contextTokens != null) usage.context_tokens = contextTokens;
  if (previous?.context_window != null) usage.context_window = previous.context_window;
  if (previous?.context_fraction != null) usage.context_fraction = previous.context_fraction;
  if (previous?.compact_threshold != null) usage.compact_threshold = previous.compact_threshold;
  if (previous?.will_compact != null) usage.will_compact = previous.will_compact;
  return usage;
}

function contextUsageFromEventPayload(payload: Record<string, unknown>): Partial<ChatUsageSummary> | null {
  const contextTokens = finiteTokenCount(payload.context_tokens_estimate);
  const contextWindow = finiteTokenCount(payload.context_window);
  const contextFraction = typeof payload.context_fraction === 'number' && Number.isFinite(payload.context_fraction)
    ? payload.context_fraction
    : null;
  const compactThreshold = finiteTokenCount(payload.compact_threshold);
  const willCompact = typeof payload.will_compact === 'boolean' ? payload.will_compact : null;
  if (
    contextTokens == null &&
    contextWindow == null &&
    contextFraction == null &&
    compactThreshold == null &&
    willCompact == null
  ) {
    return null;
  }
  return {
    context_tokens: contextTokens ?? undefined,
    context_window: contextWindow ?? undefined,
    context_fraction: contextFraction ?? undefined,
    compact_threshold: compactThreshold ?? undefined,
    will_compact: willCompact ?? undefined,
  };
}

function mergeChatUsage(
  previous: ChatUsageSummary | null,
  patch: Partial<ChatUsageSummary>,
): ChatUsageSummary {
  const next: ChatUsageSummary = {
    input_tokens: patch.input_tokens ?? previous?.input_tokens ?? 0,
    output_tokens: patch.output_tokens ?? previous?.output_tokens ?? 0,
    total_tokens: patch.total_tokens ?? previous?.total_tokens ?? 0,
  };
  const contextTokens = patch.context_tokens ?? previous?.context_tokens;
  const contextWindow = patch.context_window ?? previous?.context_window;
  const contextFraction = patch.context_fraction ?? previous?.context_fraction;
  const compactThreshold = patch.compact_threshold ?? previous?.compact_threshold;
  const willCompact = patch.will_compact ?? previous?.will_compact;
  if (contextTokens != null) next.context_tokens = contextTokens;
  if (contextWindow != null) next.context_window = contextWindow;
  if (contextFraction != null) next.context_fraction = contextFraction;
  if (compactThreshold != null) next.compact_threshold = compactThreshold;
  if (willCompact != null) next.will_compact = willCompact;
  return next;
}

function applyUsageToChat(chat: ChatSummary | null, usage: ChatUsageSummary): ChatSummary | null {
  if (!chat) return null;
  return {
    ...chat,
    cumulative_usage: {
      input_tokens: usage.input_tokens,
      output_tokens: usage.output_tokens,
      total_tokens: usage.total_tokens,
    },
    context_tokens_estimate: usage.context_tokens ?? chat.context_tokens_estimate ?? null,
  };
}

function usagePatchFromRuntimeEvent(
  chat: ChatSummary | null,
  currentUsage: ChatUsageSummary | null,
  runtimeEvent: RuntimeStreamEvent,
): { chat: ChatSummary | null; chatUsage: ChatUsageSummary } | null {
  let nextUsage = chatUsageFromSummary(chat, currentUsage) ?? currentUsage ?? null;
  let changed = false;

  if (runtimeEvent.type === 'usage') {
    const inputTokens = finiteTokenCount(runtimeEvent.input_tokens) ?? 0;
    const outputTokens = finiteTokenCount(runtimeEvent.output_tokens) ?? 0;
    const totalTokens = finiteTokenCount(runtimeEvent.total_tokens) ?? inputTokens + outputTokens;
    nextUsage = mergeChatUsage(nextUsage, {
      input_tokens: (nextUsage?.input_tokens ?? 0) + inputTokens,
      output_tokens: (nextUsage?.output_tokens ?? 0) + outputTokens,
      total_tokens: (nextUsage?.total_tokens ?? 0) + totalTokens,
    });
    changed = true;
  }

  if (runtimeEvent.type === 'stream_snapshot') {
    if (runtimeEvent.last_usage) {
      nextUsage = mergeChatUsage(nextUsage, runtimeEvent.last_usage);
      changed = true;
    }
    const contextUsage = runtimeEvent.last_context_usage
      ? contextUsageFromEventPayload(runtimeEvent.last_context_usage)
      : null;
    if (contextUsage) {
      nextUsage = mergeChatUsage(nextUsage, contextUsage);
      changed = true;
    }
  } else if (
    runtimeEvent.type === 'context_usage' ||
    runtimeEvent.type === 'compaction_started' ||
    runtimeEvent.type === 'compaction' ||
    runtimeEvent.type === 'compaction_finished'
  ) {
    const contextUsage = contextUsageFromEventPayload(runtimeEvent as unknown as Record<string, unknown>);
    if (contextUsage) {
      nextUsage = mergeChatUsage(nextUsage, contextUsage);
      changed = true;
    }
  }

  if (!nextUsage || !changed) return null;
  return {
    chat: applyUsageToChat(chat, nextUsage),
    chatUsage: nextUsage,
  };
}

function escapeGlobFragment(value: string): string {
  return value.replace(/[\\{}\[\]*?]/g, (char) => `\\${char}`);
}

function renderHtml(
  webview: vscode.Webview,
  extensionUri: vscode.Uri,
  bootstrap: WebviewBootstrap = { kind: 'sidebar' },
): string {
  const scriptUri = webview.asWebviewUri(
    vscode.Uri.joinPath(extensionUri, 'dist', 'webview', 'assets', 'index.js'),
  );
  const styleUri = webview.asWebviewUri(
    vscode.Uri.joinPath(extensionUri, 'dist', 'webview', 'assets', 'index.css'),
  );
  const currentNonce = nonce();

  return `<!DOCTYPE html>
<html lang="en">
  <head>
    <meta charset="UTF-8" />
    <meta
      http-equiv="Content-Security-Policy"
      content="default-src 'none'; img-src ${webview.cspSource} https: data:; style-src ${webview.cspSource} 'unsafe-inline'; script-src 'nonce-${currentNonce}'; font-src ${webview.cspSource};"
    />
    <meta name="viewport" content="width=device-width, initial-scale=1.0" />
    <link rel="stylesheet" href="${styleUri}" />
    <title>Cairnly Local Runtime</title>
  </head>
  <body>
    <div id="root"></div>
    <script nonce="${currentNonce}">globalThis.__CAIRNLY_WEBVIEW_BOOTSTRAP__ = ${scriptJson(bootstrap)};</script>
    <script nonce="${currentNonce}" src="${scriptUri}"></script>
  </body>
</html>`;
}

export class CairnlySidebarProvider implements vscode.WebviewViewProvider {
  private view: vscode.WebviewView | null = null;
  private readonly chatStore: WorkspaceChatStore;
  private readonly messageBuilder = new MessageBuilder();
  private chatSocket: ChatSocket | null = null;
  private readonly tabs = new TabManager();
  private readonly streams = new StreamManager();
  private readonly auth: AuthManager;
  private readonly chatOps: ChatOperations;
  private readonly runtime: RuntimeManager;
  private runtimePanel: vscode.WebviewPanel | null = null;
  private runtimePanelReady = false;

  private state: SidebarViewState = {
    ...createEmptySidebarState(),
    lines: [{ id: 'boot-0', kind: 'status', text: 'Connecting to the local runtime…' }],
  };
  private lineCounter = 1;
  private activeWorkspaceKey: string | null = null;
  private activeWorkspaceId: string | null = null;
  private webviewReady = false;
  private pendingComposerPrefill: { prompt: string; focus: boolean } | null = null;
  private loginInFlight: Promise<void> | null = null;

  constructor(
    private readonly context: vscode.ExtensionContext,
    private readonly outputChannel: vscode.LogOutputChannel,
    private readonly extensionIds: CairnlyExtensionIds,
  ) {
    this.chatStore = new WorkspaceChatStore(context.workspaceState);
    const bootstrapOptions = resolveRuntimeBootstrapOptions(
      context.extensionUri,
      String(context.extension.packageJSON.version || '0.1.0'),
    );
    const runtimeCli = createLocalRuntimeCliAdapter(bootstrapOptions);
    const logFn = this.log.bind(this);
    this.auth = new AuthManager(logFn);
    this.chatOps = new ChatOperations(logFn);
    this.runtime = new RuntimeManager(runtimeCli, logFn);
    this.log('info', 'CairnlySidebarProvider initialized');
  }

  /* ─── Logging ─── */

  private log(level: 'info' | 'warn' | 'error' | 'debug', message: string, ...args: unknown[]): void {
    const formatted = args.length > 0 ? `${message} ${args.map((a) => JSON.stringify(a)).join(' ')}` : message;
    switch (level) {
      case 'debug': this.outputChannel.debug(formatted); break;
      case 'info': this.outputChannel.info(formatted); break;
      case 'warn': this.outputChannel.warn(formatted); break;
      case 'error': this.outputChannel.error(formatted); break;
    }
  }

  /* ─── Webview Lifecycle ─── */

  resolveWebviewView(view: vscode.WebviewView): void | Thenable<void> {
    this.view = view;
    this.webviewReady = false;
    view.webview.options = {
      enableScripts: true,
      localResourceRoots: [
        vscode.Uri.joinPath(this.context.extensionUri, 'dist', 'webview'),
        vscode.Uri.joinPath(this.context.extensionUri, 'resources'),
      ],
    };
    view.webview.html = renderHtml(view.webview, this.context.extensionUri, { kind: 'sidebar' });
    this.log('info', 'Webview resolved');

    this.context.subscriptions.push(
      view.webview.onDidReceiveMessage((message: WebviewToHostMessage) => {
        this.log('debug', `Webview message: ${message.type}`);
        this.handleMessage(message).catch((err) =>
          this.log('error', `handleMessage(${message.type}) failed: ${err instanceof Error ? err.message : String(err)}`),
        );
      }),
    );

    this.postSidebarMessage({ type: 'initState', state: this.state }).catch(() => {});
    // Loading the view is passive: it must not undo a removal made in Desktop.
    this.initializeForActiveWorkspace().catch((err) =>
      this.log('error', `Initial workspace init failed: ${err instanceof Error ? err.message : String(err)}`),
    );
  }

  handleWorkspaceContextChanged(): void {
    if (!this.view) {
      return;
    }
    const folder = this.getWorkspaceFolder();
    const newKey = folder?.uri.toString() ?? null;
    if (newKey === this.activeWorkspaceKey) {
      return;
    }
    this.log('info', 'Workspace changed, re-initializing...');
    this.initializeForActiveWorkspace().catch((err) =>
      this.log('error', `Workspace re-init failed: ${err instanceof Error ? err.message : String(err)}`),
    );
  }

  /* ─── Public Commands ─── */

  async focus(): Promise<void> {
    await vscode.commands.executeCommand(`workbench.view.extension.${this.extensionIds.viewContainerId}`);
  }

  async triggerLogin(): Promise<void> {
    if (this.loginInFlight) {
      await this.addLine('status', 'Sign-in is already in progress.');
      return;
    }
    const loginFlow = this.runLoginFlow().finally(() => {
      if (this.loginInFlight === loginFlow) {
        this.loginInFlight = null;
      }
    });
    this.loginInFlight = loginFlow;
    await loginFlow;
  }

  async triggerNewChat(): Promise<void> {
    this.log('info', 'Creating new chat...');
    const folder = this.getWorkspaceFolder();
    if (!folder || this.state.runtimeStatus !== 'ready' || !this.state.runtimeUrl) {
      await this.initializeForActiveWorkspace(true, true);
      return;
    }

    const runtimeUrl = this.state.runtimeUrl;
    const token = this.runtime.nextInitToken();
    const binding = this.bindingForFolder(folder);
    const preferences = this.state.chat?.composer_preferences ?? AUTO_PREFERENCES;
    // New Chat explicitly reopens this folder even if another client archived
    // it while VS Code stayed connected. Registration may also replace its ID
    // after a Runtime database reset.
    const workspace = await registerWorkspaceBinding(runtimeUrl, binding, { restoreArchived: true });
    if (!this.runtime.isCurrentToken(token)) return;
    const created = await this.chatOps.createChat(runtimeUrl, workspace.workspace_id, binding, preferences);
    if (!this.runtime.isCurrentToken(token)) return;
    this.activeWorkspaceId = workspace.workspace_id;
    await this.patchState({
      activeWorkspaceId: workspace.workspace_id,
      workspaceRuntimeUrls: { [workspace.workspace_id]: runtimeUrl },
    });
    this.tabs.addTab(created.chat_id, created.title ?? created.chat_id);
    await this.doSyncChatRecord(runtimeUrl, folder, created.chat_id, {
      notice: `Created chat ${created.chat_id}.`,
      clearVariantCache: true,
      clearSubAgentTasks: true,
    });
    await this.doRefreshRecentChats(runtimeUrl, folder);
  }

  async triggerAskCairnly(): Promise<void> {
    await this.focusAndPrefill('askCairnly');
  }

  async triggerExplainSelection(): Promise<void> {
    await this.focusAndPrefill('explainSelection');
  }

  async triggerFixThis(): Promise<void> {
    await this.focusAndPrefill('fixThis');
  }

  async triggerWriteTests(): Promise<void> {
    await this.focusAndPrefill('writeTests');
  }

  async triggerSummarizeFile(): Promise<void> {
    await this.focusAndPrefill('summarizeFile');
  }

  async triggerLogout(): Promise<void> {
    await this.ensureReady();
    await this.runLogoutFlow();
  }

  async triggerRestartRuntime(): Promise<void> {
    await this.restartRuntimeAndReload();
  }

  /* ─── Message Dispatcher ─── */

  private async handleMessage(message: WebviewToHostMessage): Promise<void> {
    switch (message.type) {
      case 'ready':
        this.webviewReady = true;
        await this.postSidebarMessage({ type: 'initState', state: this.state });
        await this.flushPendingComposerPrefill();
        return;
      case 'submitPrompt':
        return this.submitPrompt(message.prompt);
      case 'login':
        return this.triggerLogin();
      case 'logout':
        return this.triggerLogout();
      case 'newChat':
        return this.triggerNewChat();
      case 'newChatWithPrompt':
        await this.triggerNewChat();
        return this.submitPrompt(message.prompt);
      case 'openChat':
        return this.openChat(message.chatId);
      case 'closeChat':
        return this.closeTab(message.chatId);
      case 'browseChats':
        return this.browseChats(message.query, message.scope, message.limit);
      case 'searchWorkspaceFiles':
        return this.searchWorkspaceFiles(message.query, message.limit);
      case 'openRuntimeView':
        return this.openRuntimeView(message.tab);
      case 'restartRuntime':
        return this.triggerRestartRuntime();
      case 'setComposerPreferences':
        return this.applyComposerPreferences(message.composerPreferences, 'Preferences updated.');
      case 'stopStreaming':
        this.streams.stopStream(message.chatId);
        return;
      case 'retryMessage':
        return this.retryMessage(message.messageId, message.service);
      case 'editMessage':
        return this.editMessage(message.messageId, message.content, message.service);
      case 'forkChatAtMessage':
        return this.forkChatAtMessage(message.messageId);
      case 'loadVariants':
        return this.loadVariants(message.messageId);
      case 'selectVariant':
        return this.selectMessageVariant(message.messageId);
      case 'renameChat':
        return this.renameChat(message.chatId, message.title);
      case 'pinChat':
        return this.pinChat(message.chatId, message.pinned);
      case 'archiveChat':
        return this.archiveChat(message.chatId);
      case 'respondToApproval':
        return this.respondToApproval(message.chatId, message.requestId, message.decisions, message.answers);
      case 'respondToElicitation':
        return this.respondToElicitation(message.chatId, message.elicitationId, message.action, message.content);
      case 'openMcpApp':
        return this.openMcpApp(message.resourceUri, message.serverAlias);
    }
  }

  private async respondToElicitation(
    chatId: string,
    elicitationId: string,
    action: 'accept' | 'decline' | 'cancel',
    content?: Record<string, unknown>,
  ): Promise<void> {
    await this.ensureReady();
    const runtimeUrl = this.state.runtimeUrl;
    if (!runtimeUrl) return;

    const socket = await this.ensureChatSocket(runtimeUrl);
    socket.respondToElicitation(elicitationId, action, content);
    this.messageBuilder.updateElicitationState(
      elicitationId,
      action === 'accept' ? 'accepted' : action === 'decline' ? 'declined' : 'cancelled',
    );
    await this.patchState({ messages: this.messageBuilder.getMessages() });
    this.log('info', `Elicitation response: ${action} for ${elicitationId} (chat: ${chatId})`);
  }

  private async respondToApproval(
    chatId: string,
    requestId: string,
    decisions: Record<string, ApprovalDecisionWire>,
    answers: Record<string, QuestionDecisionWire> = {},
  ): Promise<void> {
    await this.ensureReady();
    const runtimeUrl = this.state.runtimeUrl;
    if (!runtimeUrl) return;

    const socket = await this.ensureChatSocket(runtimeUrl);
    socket.respondToApproval(requestId, decisions, answers ?? {});
    await this.patchState({ pendingApproval: null });
    this.log('info', `Approval response sent for ${requestId} (chat: ${chatId})`);
  }

  private async openMcpApp(resourceUri: string, serverAlias: string): Promise<void> {
    const panel = vscode.window.createWebviewPanel(
      this.extensionIds.mcpAppPanelViewType,
      `MCP App: ${serverAlias}`,
      vscode.ViewColumn.Beside,
      {
        enableScripts: true,
        retainContextWhenHidden: true,
      },
    );
    const currentNonce = nonce();
    panel.webview.html = buildMcpAppPanelHtml({
      cspSource: panel.webview.cspSource,
      nonce: currentNonce,
      resourceUri,
      serverAlias,
      loading: true,
    });

    let resourceHtml: string | null = null;
    let error: string | null = null;
    try {
      await this.ensureReady();
      const runtimeUrl = this.state.runtimeUrl;
      if (!runtimeUrl) {
        throw new Error('Runtime URL is not available.');
      }
      const resource = await fetchMcpAppResource(runtimeUrl, resourceUri, serverAlias, this.activeWorkspaceId);
      resourceHtml = resource.html;
    } catch (err) {
      error = err instanceof Error ? err.message : String(err);
      this.log('warn', `Failed to render MCP App ${resourceUri}: ${error}`);
    }

    panel.webview.html = buildMcpAppPanelHtml({
      cspSource: panel.webview.cspSource,
      nonce: currentNonce,
      resourceUri,
      serverAlias,
      resourceHtml,
      error,
    });
  }

  private openRuntimeView(tab: RuntimePanelViewId): void {
    if (this.runtimePanel) {
      this.runtimePanel.title = runtimePanelTitle(tab, this.extensionIds.titlePrefix);
      this.runtimePanel.reveal(vscode.ViewColumn.Active);
      if (this.runtimePanelReady) {
        void this.runtimePanel.webview.postMessage({ type: 'selectRuntimePanelTab', tab });
        void this.runtimePanel.webview.postMessage({ type: 'initState', state: this.state });
      }
      return;
    }

    const panel = vscode.window.createWebviewPanel(
      this.extensionIds.runtimePanelViewType,
      runtimePanelTitle(tab, this.extensionIds.titlePrefix),
      vscode.ViewColumn.Active,
      {
        enableScripts: true,
        retainContextWhenHidden: true,
        localResourceRoots: [
          vscode.Uri.joinPath(this.context.extensionUri, 'dist', 'webview'),
          vscode.Uri.joinPath(this.context.extensionUri, 'resources'),
        ],
      },
    );
    this.runtimePanel = panel;
    this.runtimePanelReady = false;
    panel.webview.html = renderHtml(panel.webview, this.context.extensionUri, { kind: 'runtimePanel', tab });

    const messageSubscription = panel.webview.onDidReceiveMessage((message: WebviewToHostMessage) => {
      this.log('debug', `Runtime panel message: ${message.type}`);
      if (message.type === 'ready') {
        this.runtimePanelReady = true;
        void panel.webview.postMessage({ type: 'initState', state: this.state });
        return;
      }
      this.handleMessage(message).catch((err) =>
        this.log('error', `runtimePanel.handleMessage(${message.type}) failed: ${err instanceof Error ? err.message : String(err)}`),
      );
    });

    const disposeSubscription = panel.onDidDispose(() => {
      this.runtimePanel = null;
      this.runtimePanelReady = false;
      messageSubscription.dispose();
      disposeSubscription.dispose();
    });

    this.context.subscriptions.push(messageSubscription, disposeSubscription);
  }

  /* ─── IPC & State ─── */

  private nextLineId(prefix: string): string {
    const id = `${prefix}-${String(this.lineCounter)}`;
    this.lineCounter += 1;
    return id;
  }

  private async postSidebarMessage(message: HostToWebviewMessage): Promise<void> {
    if (!this.view) {
      return;
    }
    await this.view.webview.postMessage(message);
  }

  private async postRuntimePanelMessage(message: HostToWebviewMessage): Promise<void> {
    if (!this.runtimePanel || !this.runtimePanelReady) {
      return;
    }
    await this.runtimePanel.webview.postMessage(message);
  }

  private async postMessage(message: HostToWebviewMessage): Promise<void> {
    await Promise.all([
      this.postSidebarMessage(message),
      this.postRuntimePanelMessage(message),
    ]);
  }

  private async flushPendingComposerPrefill(): Promise<void> {
    if (!this.pendingComposerPrefill || !this.view || !this.webviewReady) {
      return;
    }
    const pending = this.pendingComposerPrefill;
    this.pendingComposerPrefill = null;
    await this.postSidebarMessage({
      type: 'prefillComposer',
      prompt: pending.prompt,
      focus: pending.focus,
    });
  }

  private async patchState(patch: Partial<SidebarViewState>): Promise<void> {
    this.state = { ...this.state, ...patch };
    await this.postMessage({ type: 'statePatch', patch });
  }

  private async replaceLines(lines: SidebarViewState['lines']): Promise<void> {
    this.state = { ...this.state, lines };
    await this.postMessage({ type: 'statePatch', patch: { lines } });
  }

  private async addLine(kind: SidebarViewState['lines'][number]['kind'], text: string): Promise<void> {
    const sanitized = sanitizeRuntimeDisplayText(text);
    const lines = appendLine(this.state.lines, {
      id: this.nextLineId(kind),
      kind,
      text: sanitized,
    });
    const patch: Partial<SidebarViewState> = {
      lines,
      ...(kind === 'status' || kind === 'error' ? { notice: sanitized } : {}),
    };
    await this.patchState(patch);
  }

  private async ensureChatSocket(runtimeUrl: string): Promise<ChatSocket> {
    if (this.chatSocket?.connected) {
      return this.chatSocket;
    }

    this.chatSocket = new ChatSocket({ url: runtimeUrl });
    await new Promise<void>((resolve, reject) => {
      const timeout = setTimeout(() => reject(new Error('Socket.IO connection timeout')), 10000);
      const interval = setInterval(() => {
        if (this.chatSocket?.connected) {
          clearInterval(interval);
          clearTimeout(timeout);
          resolve();
        }
      }, 50);
    });
    return this.chatSocket;
  }

  /* ─── Workspace Helpers ─── */

  private getWorkspaceFolder(): vscode.WorkspaceFolder | null {
    const activeWorkspaceFolder = vscode.window.activeTextEditor
      ? vscode.workspace.getWorkspaceFolder(vscode.window.activeTextEditor.document.uri)
      : null;
    return resolvePreferredWorkspaceFolder(vscode.workspace.workspaceFolders, activeWorkspaceFolder);
  }

  private bindingForFolder(folder: vscode.WorkspaceFolder): WorkspaceBinding {
    return resolveWorkspaceBinding({
      cwd: folder.uri.fsPath,
      workspaceRoot: folder.uri.fsPath,
      hostClient: 'vscode',
      clientName: 'VS Code',
      platform: process.platform,
      shell: process.env.SHELL ?? null,
      skillsPaths: [],
    });
  }

  private buildQuickPromptContext() {
    const editor = vscode.window.activeTextEditor;
    if (!editor) {
      return {};
    }

    const selection = editor.selection.isEmpty ? '' : editor.document.getText(editor.selection);
    const diagnostics = vscode.languages
      .getDiagnostics(editor.document.uri)
      .slice(0, 5)
      .map((diagnostic) => {
        const line = diagnostic.range.start.line + 1;
        const character = diagnostic.range.start.character + 1;
        const severity = vscode.DiagnosticSeverity[diagnostic.severity] ?? 'Diagnostic';
        return `${severity} at ${line}:${character} — ${diagnostic.message}`;
      });

    return {
      relativePath: vscode.workspace.asRelativePath(editor.document.uri, false),
      languageId: editor.document.languageId,
      selectedText: selection,
      diagnostics,
    };
  }

  private async focusAndPrefill(kind: QuickPromptKind): Promise<void> {
    const prompt = buildQuickPrompt(kind, this.buildQuickPromptContext());
    this.pendingComposerPrefill = { prompt, focus: true };
    await this.focus();
    await this.flushPendingComposerPrefill();
  }

  private async ensureReady(): Promise<void> {
    if (this.state.runtimeStatus !== 'ready' || !this.state.runtimeUrl || !this.state.chat) {
      await this.initializeForActiveWorkspace();
    }
    if (this.state.runtimeStatus !== 'ready' || !this.state.runtimeUrl || !this.state.chat) {
      throw new Error(this.state.runtimeError || 'Runtime is not ready.');
    }
  }

  /* ─── Initialization ─── */

  private async initializeForActiveWorkspace(forceNewChat = false, restoreArchived = false): Promise<void> {
    this.log('info', 'Initializing for active workspace', { forceNewChat });
    const folder = this.getWorkspaceFolder();
    const token = this.runtime.nextInitToken();

    if (!folder) {
      this.log('warn', 'No workspace folder found');
      this.activeWorkspaceKey = null;
      await this.patchState({
        ...createEmptySidebarState(),
        runtimeStatus: 'error',
        runtimeError: 'Open a workspace folder to use the local runtime.',
        lines: [{ id: 'workspace-0', kind: 'status', text: 'Open a workspace folder to use Cairnly.' }],
      });
      return;
    }

    const workspaceKey = folder.uri.toString();
    this.activeWorkspaceKey = workspaceKey;
    this.lineCounter = 1;
    await this.patchState({
      workspaceLabel: folder.name,
      workspacePath: folder.uri.fsPath,
      activeWorkspaceId: null,
      activeWorkspaceKind: 'local',
      workspaceRuntimeUrls: {},
      runtimeStatus: 'starting',
      runtimeError: null,
      runtimeUrl: null,
      notice: null,
      user: null,
      chat: null,
      resolved: null,
      models: [],
      llms: [],
      mcpServers: [],
      installedSkills: [],
      chatBrowseQuery: '',
      chatBrowseScope: 'workspace',
      chatBrowseLimit: WORKSPACE_HISTORY_PAGE_SIZE,
      chatBrowseHasMore: false,
      pinnedChats: [],
      isBusy: false,
      variantsByMessageId: {},
      subAgentTasks: {},
      pendingApproval: null,
      workspaceFileSuggestions: [],
      lines: [{ id: 'boot-0', kind: 'status', text: 'Connecting to the local runtime…' }],
    });

    try {
      // Phase 1: All async fetches — no state mutations yet
      const initResult = await this.runtime.ensureRuntimeReady(AUTO_PREFERENCES);
      if (!this.runtime.isCurrentToken(token)) return;

      const runtimeUrl = initResult.runtimeUrl;

      const binding = this.bindingForFolder(folder);

      const storedChatId = forceNewChat ? null : this.chatStore.getChatId(workspaceKey);

      this.log('info', 'Restoring or creating chat...');
      const chatResult = await this.chatOps.restoreWorkspaceSession(
        runtimeUrl, binding, storedChatId, forceNewChat, AUTO_PREFERENCES, folder.uri.fsPath, restoreArchived,
      );
      const workspaceId = chatResult.workspaceId;
      this.activeWorkspaceId = workspaceId;
      this.log('info', `Chat loaded: ${chatResult.chat.chat_id} (${chatResult.messages.length} messages)`);
      if (!this.runtime.isCurrentToken(token)) return;

      let activeChat = chatResult.chat;
      let activeResolved = initResult.resolved;
      const defaultLlmId = resolveValidLlmId(initResult.llms, activeChat.composer_preferences.llm_id);
      if (defaultLlmId && defaultLlmId !== activeChat.composer_preferences.llm_id) {
        const updated = await this.chatOps.updateComposerPreferences(
          runtimeUrl,
          workspaceId,
          activeChat.chat_id,
          {
            ...activeChat.composer_preferences,
            llm_id: defaultLlmId,
          },
        );
        if (!this.runtime.isCurrentToken(token)) return;
        activeChat = updated.chat;
        activeResolved = updated.resolved;
      }

      const [browser, installedSkills] = await Promise.all([
        this.chatOps.refreshRecentChats(runtimeUrl, workspaceId, ''),
        fetchInstalledSkills(runtimeUrl, workspaceId),
      ]);
      if (!this.runtime.isCurrentToken(token)) return;

      // Phase 2: Atomic commit — all async work done, apply state in one shot
      this.messageBuilder.reset(chatResult.messages);
      await this.chatStore.setChatId(workspaceKey, activeChat.chat_id);
      this.tabs.addTab(activeChat.chat_id, activeChat.title ?? activeChat.chat_id);

      const readyState: SidebarViewState = {
        ...createEmptySidebarState(),
        workspaces: [],
        activeWorkspaceId: workspaceId,
        activeWorkspaceKind: 'local',
        workspaceLabel: folder.name,
        workspacePath: folder.uri.fsPath,
        workspaceRuntimeUrls: { [workspaceId]: runtimeUrl },
        lifecycle: initResult.user
          ? { phase: 'ready', userId: initResult.user.id ?? initResult.user.username ?? 'user', runtimeUrl }
          : { phase: 'ready', userId: 'anonymous', runtimeUrl },
        runtimeStatus: 'ready',
        runtimeUrl,
        runtimeError: null,
        user: initResult.user,
        chat: activeChat,
        chatUsage: chatUsageFromSummary(activeChat),
        resolved: activeResolved,
        models: initResult.models,
        llms: initResult.llms,
        mcpServers: initResult.mcpServers,
        installedSkills,
        recentChats: browser.recentChats,
        pinnedChats: browser.pinnedChats,
        chatBrowseQuery: '',
        chatBrowseScope: 'workspace',
        chatBrowseLimit: browser.limit,
        chatBrowseHasMore: browser.hasMore,
        lines: chatResult.lines,
        messages: this.messageBuilder.getMessages(),
        variantsByMessageId: {},
        subAgentTasks: {},
        pendingApproval: null,
        streamingMessageId: null,
        isBusy: this.streams.isBusy(),
        openChats: this.tabs.getOpenChats(),
        activeChatId: activeChat.chat_id,
        streamingChatIds: this.streams.getActiveStreamChatIds(),
        workspaceFileSuggestions: [],
        notice: null,
      };
      this.state = readyState;
      await this.postMessage({ type: 'initState', state: readyState });

    } catch (error) {
      if (!this.runtime.isCurrentToken(token)) return;
      // Only an explicit New chat restores a folder removed elsewhere.
      const errorMsg = isRuntimeError(error) && error.status === 409 && error.code === 'workspace_archived'
        ? 'This folder was removed from Cairnly. Start a new chat to reopen it.'
        : error instanceof Error ? error.message : String(error);
      this.log('error', `Initialization failed: ${errorMsg}`);
      const errorState: SidebarViewState = {
        ...this.state,
        runtimeStatus: 'error',
        runtimeError: errorMsg,
        runtimeUrl: null,
        lines: [{ id: 'runtime-error-0', kind: 'error', text: errorMsg }],
      };
      this.state = errorState;
      await this.postMessage({ type: 'initState', state: errorState });
    }
  }

  /* ─── Auth ─── */

  private async runLoginFlow(): Promise<void> {
    try {
      await this.ensureReady();
      const runtimeUrl = this.state.runtimeUrl;
      if (!runtimeUrl) return;

      const start = await this.auth.beginLogin(runtimeUrl);

      if (start.status === 'already_authenticated') {
        await this.patchState({ user: start.user });
        await this.addLine('status', `Already signed in as ${start.user.name || start.user.username || start.user.id || 'user'}.`);
        return;
      }

      // Open browser for auth
      await vscode.env.openExternal(vscode.Uri.parse(start.authUrl));
      await this.addLine('status', 'Opened your browser for sign-in.');
      await this.addLine('status', start.authUrl);

      const completion = await this.auth.waitForAuthentication(runtimeUrl);
      if (completion.status === 'authenticated') {
        await this.patchState({ user: completion.user });
        await this.addLine('status', `Signed in as ${completion.user.name || completion.user.username || completion.user.id || 'user'}.`);
      } else if (completion.status === 'callback_failed') {
        await this.addLine('error', `Sign-in failed: ${completion.message}`);
      } else if (completion.status === 'cancelled') {
        await this.addLine('status', 'Sign-in cancelled.');
      } else {
        await this.addLine('status', 'Still waiting for the login callback. Try again if needed.');
      }
    } catch (error) {
      const message = describeError(error);
      this.log('error', `Login flow failed: ${message}`);
      await this.addLine('error', `Sign-in failed: ${message}`);
    }
  }

  private async runLogoutFlow(): Promise<void> {
    const runtimeUrl = this.state.runtimeUrl;
    if (!runtimeUrl) return;

    await this.auth.logout(runtimeUrl);
    await this.patchState({ user: null });
    await this.addLine('status', 'Signed out.');
  }

  /* ─── Runtime Restart ─── */

  private async restartRuntimeAndReload(): Promise<void> {
    const folder = this.getWorkspaceFolder();
    if (!folder) {
      await this.initializeForActiveWorkspace();
      return;
    }

    await this.patchState({
      runtimeStatus: 'starting',
      runtimeError: null,
      notice: 'Restarting local runtime…',
      lines: [{ id: 'restart-0', kind: 'status', text: 'Restarting local runtime…' }],
    });

    await this.runtime.restart();
    await this.initializeForActiveWorkspace(true);
  }

  /* ─── Chat Record Helpers ─── */

  private async doRefreshRecentChats(runtimeUrl: string, folder: vscode.WorkspaceFolder): Promise<void> {
    const browser = await this.chatOps.refreshRecentChats(
      runtimeUrl,
      this.activeWorkspaceId!,
      this.state.chatBrowseQuery,
      this.state.chatBrowseLimit,
    );
    await this.patchState({
      recentChats: browser.recentChats,
      pinnedChats: browser.pinnedChats,
      chatBrowseScope: 'workspace',
      chatBrowseLimit: browser.limit,
      chatBrowseHasMore: browser.hasMore,
    });
  }

  private async doSyncChatRecord(
    runtimeUrl: string,
    folder: vscode.WorkspaceFolder,
    chatId: string,
    options: { notice?: string | null; clearVariantCache?: boolean; clearSubAgentTasks?: boolean } = {},
  ): Promise<void> {
    const result = await this.chatOps.syncChatRecord(
      runtimeUrl, this.activeWorkspaceId!, chatId, folder.uri.fsPath,
    );
    await this.chatStore.setChatId(folder.uri.toString(), result.summary.chat_id);
    this.messageBuilder.reset(result.structuredMessages);
    this.tabs.addTab(chatId, result.summary.title ?? chatId);
    await this.patchState({
      chat: result.summary,
      chatUsage: chatUsageFromSummary(
        result.summary,
        this.state.chat?.chat_id === chatId ? this.state.chatUsage : null,
      ),
      resolved: result.resolved,
      lines: result.lines,
      messages: result.structuredMessages,
      variantsByMessageId: options.clearVariantCache ? {} : this.state.variantsByMessageId,
      subAgentTasks: options.clearSubAgentTasks ? {} : this.state.subAgentTasks,
      pendingApproval: null,
      streamingMessageId: null,
      notice: options.notice ?? this.state.notice,
      openChats: this.tabs.getOpenChats(),
      activeChatId: chatId,
    });
  }

  private async forgetUnavailableChat(
    chatId: string,
    folder: vscode.WorkspaceFolder,
    notice: string,
    reloadActiveChat: boolean,
  ): Promise<void> {
    this.log('warn', `Chat ${chatId} was not found; removing stale reference.`);
    this.tabs.closeTab(chatId);
    const workspaceKey = folder.uri.toString();
    if (this.chatStore.getChatId(workspaceKey) === chatId) {
      await this.chatStore.clearChatId(workspaceKey);
    }

    if (reloadActiveChat) {
      await this.initializeForActiveWorkspace(true);
      await this.addLine('status', notice);
      return;
    }

    await this.patchState({
      openChats: this.tabs.getOpenChats(),
      notice,
    });
  }

  /* ─── Chat Operations ─── */

  private async openChat(chatId: string): Promise<void> {
    await this.ensureReady();
    const folder = this.getWorkspaceFolder();
    if (!this.state.runtimeUrl || !folder) return;
    try {
      await this.doSyncChatRecord(this.state.runtimeUrl, folder, chatId, {
        notice: `Opened chat ${chatId}.`,
        clearVariantCache: true,
        clearSubAgentTasks: true,
      });
    } catch (error) {
      if (!isChatNotFoundError(error)) {
        throw error;
      }
      const reloadActiveChat = this.state.chat?.chat_id === chatId || this.state.activeChatId === chatId;
      await this.forgetUnavailableChat(
        chatId,
        folder,
        reloadActiveChat
          ? 'The active chat was no longer available, so I started a new one.'
          : `Removed unavailable chat ${chatId}.`,
        reloadActiveChat,
      );
      return;
    }
    await this.doRefreshRecentChats(this.state.runtimeUrl, folder);
  }

  private async closeTab(chatId: string): Promise<void> {
    this.streams.stopStream(chatId);
    const nextChatId = this.tabs.closeTab(chatId);

    if (this.state.chat?.chat_id === chatId) {
      if (nextChatId) {
        await this.openChat(nextChatId);
      } else {
        await this.initializeForActiveWorkspace(true);
      }
    } else {
      await this.patchState({ openChats: this.tabs.getOpenChats() });
    }
  }

  private async applyComposerPreferences(
    nextPreferences: ComposerPreferences,
    successMessage: string,
  ): Promise<void> {
    await this.ensureReady();
    const runtimeUrl = this.state.runtimeUrl;
    const chat = this.state.chat;
    if (!runtimeUrl || !chat) return;

    let updatedChat;
    let resolved;
    try {
      const result = await this.chatOps.updateComposerPreferences(
        runtimeUrl, this.activeWorkspaceId!, chat.chat_id, nextPreferences,
      );
      updatedChat = result.chat;
      resolved = result.resolved;
    } catch (error) {
      if (!isChatNotFoundError(error)) {
        throw error;
      }
      const folder = this.getWorkspaceFolder();
      if (!folder) return;
      await this.forgetUnavailableChat(
        chat.chat_id,
        folder,
        'The active chat was no longer available, so I started a new one.',
        true,
      );
      return;
    }
    await this.patchState({ chat: updatedChat, resolved });
    await this.addLine('status', successMessage);
  }

  private async renameChat(chatId: string, title: string): Promise<void> {
    await this.ensureReady();
    const runtimeUrl = this.state.runtimeUrl;
    const folder = this.getWorkspaceFolder();
    if (!runtimeUrl || !folder) return;

    const updated = await this.chatOps.renameChat(runtimeUrl, this.activeWorkspaceId!, chatId, title);
    this.tabs.addTab(chatId, updated.title ?? chatId);
    if (this.state.chat?.chat_id === chatId) {
      await this.doSyncChatRecord(runtimeUrl, folder, chatId, {
        notice: 'Chat renamed.',
        clearVariantCache: false,
      });
    } else {
      await this.patchState({ openChats: this.tabs.getOpenChats() });
    }
    await this.doRefreshRecentChats(runtimeUrl, folder);
  }

  private async pinChat(chatId: string, pinned: boolean): Promise<void> {
    await this.ensureReady();
    const runtimeUrl = this.state.runtimeUrl;
    const folder = this.getWorkspaceFolder();
    if (!runtimeUrl || !folder) return;

    await this.chatOps.pinChat(runtimeUrl, this.activeWorkspaceId!, chatId, pinned);
    if (this.state.chat?.chat_id === chatId) {
      await this.doSyncChatRecord(runtimeUrl, folder, chatId, {
        notice: pinned ? 'Chat pinned.' : 'Chat unpinned.',
        clearVariantCache: false,
      });
    }
    await this.doRefreshRecentChats(runtimeUrl, folder);
  }

  private async archiveChat(chatId: string): Promise<void> {
    await this.ensureReady();
    const runtimeUrl = this.state.runtimeUrl;
    const folder = this.getWorkspaceFolder();
    if (!runtimeUrl || !folder) return;

    await this.chatOps.archiveChat(runtimeUrl, this.activeWorkspaceId!, chatId);
    if (this.tabs.includes(chatId)) {
      await this.closeTab(chatId);
    }
    if (this.state.chat?.chat_id === chatId) {
      await this.initializeForActiveWorkspace(true);
      return;
    }
    await this.doRefreshRecentChats(runtimeUrl, folder);
  }

  private async forkChatAtMessage(messageId: string): Promise<void> {
    await this.ensureReady();
    const runtimeUrl = this.state.runtimeUrl;
    const chat = this.state.chat;
    if (!runtimeUrl || !chat) return;

    const forkedChat = await this.chatOps.forkChat(runtimeUrl, this.activeWorkspaceId!, chat.chat_id, messageId);
    this.tabs.addTab(forkedChat.chat_id, forkedChat.title ?? forkedChat.chat_id);
    await this.openChat(forkedChat.chat_id);
  }

  private async loadVariants(messageId: string): Promise<void> {
    await this.ensureReady();
    const runtimeUrl = this.state.runtimeUrl;
    const chat = this.state.chat;
    if (!runtimeUrl || !chat) return;

    const structuredVariants = await this.chatOps.loadVariants(runtimeUrl, this.activeWorkspaceId!, chat.chat_id, messageId);
    await this.patchState({
      variantsByMessageId: {
        ...this.state.variantsByMessageId,
        [messageId]: structuredVariants,
      },
    });
  }

  private async selectMessageVariant(messageId: string): Promise<void> {
    await this.ensureReady();
    const runtimeUrl = this.state.runtimeUrl;
    const chat = this.state.chat;
    const folder = this.getWorkspaceFolder();
    if (!runtimeUrl || !chat || !folder) return;

    await this.chatOps.selectVariant(runtimeUrl, this.activeWorkspaceId!, chat.chat_id, messageId);
    await this.doSyncChatRecord(runtimeUrl, folder, chat.chat_id, {
      notice: 'Switched message version.',
      clearVariantCache: false,
    });
  }

  private async browseChats(
    query: string,
    _scope: SidebarViewState['chatBrowseScope'],
    limit?: number,
  ): Promise<void> {
    await this.ensureReady();
    const runtimeUrl = this.state.runtimeUrl;
    const folder = this.getWorkspaceFolder();
    if (!runtimeUrl || !folder) return;

    const browser = await this.chatOps.refreshRecentChats(
      runtimeUrl,
      this.activeWorkspaceId!,
      query,
      coerceWorkspaceHistoryLimit(limit, WORKSPACE_HISTORY_PAGE_SIZE),
    );
    await this.patchState({
      chatBrowseQuery: query,
      chatBrowseScope: 'workspace',
      chatBrowseLimit: browser.limit,
      chatBrowseHasMore: browser.hasMore,
      recentChats: browser.recentChats,
      pinnedChats: browser.pinnedChats,
    });
  }

  private async searchWorkspaceFiles(query: string, limit = 48): Promise<void> {
    const folder = this.getWorkspaceFolder();
    if (!folder) {
      await this.patchState({ workspaceFileSuggestions: [] });
      return;
    }

    const normalized = query.trim().replace(/^@+/, '').slice(0, 120);
    const pattern = normalized ? `**/*${escapeGlobFragment(normalized)}*` : '**/*';
    const maxResults = Math.max(8, Math.min(limit, 80));
    const uris = await vscode.workspace.findFiles(
      new vscode.RelativePattern(folder, pattern),
      '**/{.git,node_modules,dist,build,out,.next,.venv,__pycache__}/**',
      maxResults,
    );
    const suggestions: WorkspaceFileSuggestion[] = uris.map((uri) => {
      const relativePath = vscode.workspace.asRelativePath(uri, false).replace(/\\/g, '/');
      return {
        path: relativePath,
        label: relativePath,
        kind: 'file',
      };
    });
    await this.patchState({ workspaceFileSuggestions: suggestions });
  }

  private async handleRuntimeUtilityCommand(command: RuntimeUtilityCommand): Promise<void> {
    await this.ensureReady();
    const runtimeUrl = this.state.runtimeUrl;
    const chat = this.state.chat;
    const workspaceId = this.activeWorkspaceId;
    if (!runtimeUrl || !chat || !workspaceId) return;

    const result = await runRuntimeUtilityCommand({
      runtimeUrl,
      workspaceId,
      chatId: chat.chat_id,
      command,
      workspaceLabel: this.state.workspaceLabel,
      workspaceRoot: this.state.workspacePath,
    });
    await this.addLine('status', result.message);
    if (command.kind === 'installSkill') {
      await this.patchState({
        installedSkills: await fetchInstalledSkills(runtimeUrl, workspaceId),
      });
    }
    if (result.continuation) {
      await this.runPromptAction({
        prompt: result.continuation.prompt,
        service: result.continuation.harnessMode,
        showUserMessage: false,
      });
    }
  }

  /* ─── Streaming & Prompt ─── */

  private findMessage(messageId: string): { message: SidebarViewState['messages'][number]; index: number } | null {
    const index = this.state.messages.findIndex((message) => message.id === messageId || message.messageId === messageId);
    if (index < 0) return null;
    return { message: this.state.messages[index], index };
  }

  private async runPromptAction(options: {
    prompt: string;
    mode?: 'append' | 'edit' | 'regenerate';
    parentMessageId?: string | null;
    service?: string | null;
    showUserMessage?: boolean;
    baseMessages?: SidebarViewState['messages'];
  }): Promise<void> {
    this.log('info', `Running prompt action (mode=${options.mode ?? 'append'})`, { promptLength: options.prompt.length });
    await this.ensureReady();
    const runtimeUrl = this.state.runtimeUrl;
    const chat = this.state.chat;
    const folder = this.getWorkspaceFolder();
    if (!runtimeUrl || !chat || !folder) return;

    const chatId = chat.chat_id;
    const controller = this.streams.startStream(chatId);
    let pendingStreamPatch: Partial<SidebarViewState> | null = null;
    let streamPatchTimer: ReturnType<typeof setTimeout> | null = null;
    const flushStreamPatch = () => {
      if (streamPatchTimer) {
        clearTimeout(streamPatchTimer);
        streamPatchTimer = null;
      }
      if (!pendingStreamPatch) return;
      const patch = pendingStreamPatch;
      pendingStreamPatch = null;
      void this.postMessage({ type: 'statePatch', patch });
    };
    const scheduleStreamPatch = (
      patch: Partial<SidebarViewState>,
      force = false,
    ) => {
      pendingStreamPatch = { ...(pendingStreamPatch ?? {}), ...patch };
      if (force) {
        flushStreamPatch();
        return;
      }
      if (!streamPatchTimer) {
        streamPatchTimer = setTimeout(flushStreamPatch, 16);
      }
    };

    await this.patchState({
      isBusy: true,
      notice: null,
      pendingApproval: null,
      streamingChatIds: this.streams.getActiveStreamChatIds(),
    });

    const assistantLineId = this.nextLineId('assistant');

    try {
      const socket = await this.ensureChatSocket(runtimeUrl);

      // Set up base messages if provided
      if (options.baseMessages) {
        this.messageBuilder.reset(options.baseMessages);
      }

      // Add optimistic user message
      const showUser = options.showUserMessage !== false;
      if (showUser && options.prompt?.trim()) {
        this.messageBuilder.addUserMessage(options.prompt.trim());
      }

      // Create resumable session
      const resumable = new ResumableSession(socket, chatId, this.messageBuilder);
      const onAbort = () => { resumable.cancel(); };
      controller.signal.addEventListener('abort', onAbort);

      resumable.onChange = (messages: StructuredMessage[], runtimeEvent?: RuntimeStreamEvent) => {
        let pendingApproval = this.state.pendingApproval;
        let subAgentTasks = this.state.subAgentTasks;
        let usagePatch: { chat: SidebarViewState['chat']; chatUsage: SidebarViewState['chatUsage'] } | null = null;
        if (runtimeEvent) {
          usagePatch = usagePatchFromRuntimeEvent(this.state.chat, this.state.chatUsage, runtimeEvent);
          const nextLines = applyRuntimeEventToLines(
            this.state.lines,
            assistantLineId,
            runtimeEvent,
            (prefix) => this.nextLineId(prefix),
          );
          if (runtimeEvent.type === 'approval_request') {
            pendingApproval = pendingApprovalFromEvent(runtimeEvent);
          } else if (runtimeEvent.type === 'done' || runtimeEvent.type === 'error') {
            pendingApproval = null;
          }
          if (runtimeEvent.type === 'sub_agent_event') {
            subAgentTasks = applySubAgentEventToTasks(subAgentTasks, runtimeEvent);
          }
          this.state = { ...this.state, ...(usagePatch ?? {}), lines: nextLines, pendingApproval, subAgentTasks };
        }
        // The session settles dangling tool calls once the turn is terminal
        // (a done/error event, or a snapshot joined already terminal); settle
        // delegated tasks alongside them, or a stopped sub-agent spins forever.
        if (resumable.status === 'done' || resumable.status === 'error') {
          subAgentTasks = settleDanglingSubAgentTasks(subAgentTasks);
        }
        const lastAssistant = messages.filter((message) => message.role === 'assistant').pop();
        this.state = {
          ...this.state,
          ...(usagePatch ?? {}),
          messages,
          pendingApproval,
          subAgentTasks,
          streamingMessageId: lastAssistant?.id ?? null,
        };
        scheduleStreamPatch(
          {
            lines: this.state.lines,
            messages,
            pendingApproval,
            subAgentTasks,
            streamingMessageId: lastAssistant?.id ?? null,
            ...(usagePatch ?? {}),
          },
          runtimeEvent?.type === 'approval_request' ||
            runtimeEvent?.type === 'done' ||
            runtimeEvent?.type === 'error',
        );
      };

      try {
        const ack = await resumable.join();
        if (resumable.status === 'idle') {
          await resumable.sendPrompt(options.prompt ?? '', {
            mode: options.mode ?? 'append',
            parent_message_id: options.parentMessageId ?? undefined,
            harness_mode: options.service ?? chat.composer_preferences.mode,
            llm_id: chat.composer_preferences.llm_id,
            extra_tool_server_ids: chat.composer_preferences.extra_tool_server_ids,
          });
        }
        await resumable.waitForTerminal();
      } finally {
        controller.signal.removeEventListener('abort', onAbort);
        resumable.dispose();
      }

      flushStreamPatch();
      await this.doSyncChatRecord(runtimeUrl, folder, chatId, { clearVariantCache: true });

      // Auto-name untitled chats from the first user prompt
      const refreshedChat = this.state.chat;
      if (refreshedChat && !refreshedChat.title && options.prompt) {
        const autoTitle = await this.chatOps.autoNameChat(runtimeUrl, this.activeWorkspaceId!, chatId, options.prompt, AUTO_TITLE_MAX_LENGTH);
        this.tabs.addTab(chatId, autoTitle);
      }

      await this.doRefreshRecentChats(runtimeUrl, folder);
      this.log('info', 'Prompt action completed successfully');
    } catch (error) {
      if (error instanceof Error && error.name === 'AbortError') {
        this.log('info', 'Generation stopped by user');
        this.messageBuilder.applyEvent({ type: 'status', message: 'Generation stopped.' });
        this.messageBuilder.settleDanglingToolCalls();
        await this.patchState({
          messages: this.messageBuilder.getMessages(),
          subAgentTasks: settleDanglingSubAgentTasks(this.state.subAgentTasks),
          pendingApproval: null,
          streamingMessageId: null,
        });
        return;
      }
      this.log('error', `Prompt action failed: ${error instanceof Error ? error.message : String(error)}`);

      const message = error instanceof Error ? error.message : String(error);
      const nextLines = appendLine(this.state.lines, {
        id: this.nextLineId('error'),
        kind: 'error',
        text: message,
      });

      this.messageBuilder.applyEvent({ type: 'error', error: message });
      this.messageBuilder.settleDanglingToolCalls();
      const subAgentTasks = settleDanglingSubAgentTasks(this.state.subAgentTasks);

      this.state = {
        ...this.state,
        lines: nextLines,
        messages: this.messageBuilder.getMessages(),
        subAgentTasks,
        pendingApproval: null,
        streamingMessageId: null,
      };
      await this.postMessage({
        type: 'statePatch',
        patch: { lines: nextLines, messages: this.state.messages, subAgentTasks, pendingApproval: null, streamingMessageId: null },
      });
    } finally {
      flushStreamPatch();
      this.streams.endStream(chatId);
      await this.patchState({
        isBusy: this.streams.isBusy(),
        pendingApproval: null,
        streamingMessageId: null,
        streamingChatIds: this.streams.getActiveStreamChatIds(),
      });
    }
  }

  private async submitPrompt(rawValue: string): Promise<void> {
    const submitted = normalizeSubmittedPrompt(rawValue);
    if (!submitted) return;
    const runtimeCommand = parseRuntimeUtilityCommand(submitted);
    if (runtimeCommand) {
      await this.handleRuntimeUtilityCommand(runtimeCommand);
      return;
    }
    await this.runPromptAction({ prompt: submitted });
  }

  private async retryMessage(messageId: string, service?: string | null): Promise<void> {
    const found = this.findMessage(messageId);
    if (!found) return;

    let target = found;
    if (target.message.role === 'assistant') {
      for (let index = target.index - 1; index >= 0; index -= 1) {
        const candidate = this.state.messages[index];
        if (candidate.role === 'user') {
          target = { message: candidate, index };
          break;
        }
      }
    }
    if (target.message.role !== 'user') return;

    await this.runPromptAction({
      prompt: target.message.content,
      mode: 'regenerate',
      parentMessageId: target.message.messageId ?? target.message.id,
      service,
      showUserMessage: false,
      baseMessages: this.state.messages.slice(0, target.index + 1),
    });
  }

  private async editMessage(
    messageId: string,
    content: string,
    service?: string | null,
  ): Promise<void> {
    const found = this.findMessage(messageId);
    const trimmed = normalizeSubmittedPrompt(content);
    if (!found || found.message.role !== 'user' || !trimmed) return;

    await this.runPromptAction({
      prompt: trimmed,
      mode: 'edit',
      parentMessageId: found.message.messageId ?? found.message.id,
      service,
      baseMessages: this.state.messages.slice(0, found.index),
    });
  }
}
