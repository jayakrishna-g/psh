import { globalShortcut, type WebContents } from 'electron';
import { randomUUID } from 'node:crypto';
import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import log from 'electron-log/main.js';
import type Store from 'electron-store';
import { createChat, fetchLatestChat } from 'cairnly-runtime-bindings/api';
import type { ComposerPreferences } from 'cairnly-runtime-bindings';

import { PROJECTLESS_WORKSPACE_FOLDER, type DesktopStoreSchema } from '../config/store.js';
import { runtimeHomePaths } from '../runtime/runtime-paths.js';
import type { Orchestrator } from '../workspaces/orchestrator.js';
import type { DesktopPetWindowController } from './desktop-pet-window.js';
import { IPC } from '../../shared/channels.js';
import { normalizePetPrompt } from '../../shared/desktop-pet-types.js';
import {
  DEFAULT_GHOST_MODE_SHORTCUT,
  type GhostModeInvocation,
  type GhostModeShortcutSettings,
  type GhostModeSnapshot,
  type GhostModeView,
} from '../../shared/ghost-mode-types.js';

const GHOST_WORKSPACE_LABEL = 'No project';

type InvocationContext = { controller: AbortController; userId: string | null; view: GhostModeView; initialSubmission?: GhostModeInvocation['initialSubmission'] };

const AUTO_PREFERENCES: ComposerPreferences = {
  mode: null,
  llm_id: null,
  thinking_level: null,
  extra_tool_server_ids: [],
  disabled_mcp_server_ids: [],
};

function errorMessage(error: unknown): string {
  return error instanceof Error && error.message.trim()
    ? error.message
    : 'Pet could not start. Try again.';
}

export class GhostModeController {
  private get win() { return this.surface.getWindow(); }
  private snapshot: GhostModeSnapshot = { status: 'idle' };
  private shortcutError: string | null = null;
  private registeredAccelerator: string | null = null;
  private pendingInvocation: AbortController | null = null;
  private unsubscribeUser: (() => void) | null = null;
  private selectedChatId: string | null = null;
  private claimedSubmissionId: string | null = null;
  private disposed = false;

  constructor(
    private readonly store: Store<DesktopStoreSchema>,
    private readonly orchestrator: Orchestrator,
    private readonly onWindowVisibilityChanged: (visible: boolean) => void,
    private readonly surface: DesktopPetWindowController,
  ) {
    surface.connectChat(
      () => {
        if (!this.win?.webContents.isDevToolsOpened()) this.hide();
      },
      () => this.suspendChat(),
    );
  }

  start(): GhostModeShortcutSettings {
    this.disposed = false;
    this.unsubscribeUser ??= this.orchestrator.onAuthenticatedUserChanged(() => this.clearSession());
    return this.registerShortcut(this.store.get('ghostModeShortcut'), false);
  }

  dispose(): void {
    this.disposed = true;
    this.unsubscribeUser?.();
    this.unsubscribeUser = null;
    if (this.registeredAccelerator) {
      globalShortcut.unregister(this.registeredAccelerator);
      this.registeredAccelerator = null;
    }
    this.clearSession();
    this.surface.dispose();
  }

  private clearSession(): void {
    this.cancelInvocation();
    this.snapshot = { status: 'idle' };
    this.selectedChatId = null;
    this.claimedSubmissionId = null;
    // The shared host destroys its renderer on account changes. Clear this
    // controller's state too, without allocating another native window.
    this.surface.collapsePanel();
    this.win?.webContents.send(IPC.ghostModeSnapshot, this.snapshot);
    this.onWindowVisibilityChanged(false);
  }

  getShortcutSettings(): GhostModeShortcutSettings {
    const accelerator = this.store.get('ghostModeShortcut');
    return {
      accelerator,
      registered: this.registeredAccelerator === accelerator
        && globalShortcut.isRegistered(accelerator),
      error: this.shortcutError,
    };
  }

  setShortcut(accelerator: string): GhostModeShortcutSettings {
    const normalized = accelerator.trim();
    if (!normalized) {
      return {
        accelerator: this.store.get('ghostModeShortcut'),
        registered: Boolean(this.registeredAccelerator),
        error: 'Choose a shortcut that includes a key and at least one modifier.',
      };
    }
    return this.registerShortcut(normalized, true);
  }

  getSnapshot(): GhostModeSnapshot {
    return this.snapshot;
  }

  invoke(): void {
    void this.enqueueInvocation(true);
  }

  private toggle(): void {
    if (this.disposed) return;
    // A second press also cancels a chat that is still opening.
    // Keep explicit open/retry requests separate from the global toggle.
    if (this.pendingInvocation) {
      this.hide();
      return;
    }
    if (this.surface.isPanelVisible()) {
      // Toggle only the focused panel closed. An unfocused panel should be
      // raised in place without another chat bootstrap.
      if (this.win?.isFocused() || !this.surface.focusPanel()) this.hide();
      return;
    }
    this.invoke();
  }

  createFreshChat(): void {
    void this.enqueueInvocation(false);
  }

  openFromPet(view: GhostModeView = 'chat'): Promise<GhostModeInvocation | null> {
    // The pet is a launcher, not another composer. Reuse the selected chat and
    // let ChatShell select a valid model and own admission, drafts and errors.
    if (!this.orchestrator.getAuthenticatedUserId()) return Promise.resolve(null);
    return this.enqueueInvocation(true, view);
  }

  submitFromPet(request: unknown): Promise<GhostModeInvocation | null> {
    const prompt = normalizePetPrompt(request);
    if (!prompt || !this.orchestrator.getAuthenticatedUserId()) return Promise.resolve(null);
    return this.enqueueInvocation(false, 'chat', { id: randomUUID(), ...prompt });
  }

  claimSubmissionFromRenderer(sender: WebContents, id: unknown): boolean {
    if (!this.win || this.win.isDestroyed() || this.win.webContents !== sender
      || this.snapshot.status !== 'ready'
      || this.snapshot.invocation.userId !== this.orchestrator.getAuthenticatedUserId()
      || typeof id !== 'string' || this.claimedSubmissionId === id
      || this.snapshot.invocation.initialSubmission?.id !== id) return false;
    // Claim before admission. Failed sends remain an editable composer draft;
    // reopening/reloading must never silently submit the same prompt again.
    const { initialSubmission: _submission, ...invocation } = this.snapshot.invocation;
    this.claimedSubmissionId = id;
    this.snapshot = { ...this.snapshot, invocation };
    return true;
  }

  hide(): void {
    this.suspendChat();
    this.surface.collapsePanel();
  }

  /** Switching panels cancels opening work, never the running runtime turn. */
  suspendChat(): void {
    this.cancelInvocation();
    this.onWindowVisibilityChanged(false);
  }

  resizeFromRenderer(sender: WebContents, request: unknown): void {
    const win = this.win;
    if (!win || win.isDestroyed() || win.webContents !== sender) return;
    if (!request || typeof request !== 'object') return;
    const rawWidth = (request as { width?: unknown }).width;
    const rawHeight = (request as { height?: unknown }).height;
    if (typeof rawWidth !== 'number' || !Number.isFinite(rawWidth)) return;
    if (typeof rawHeight !== 'number' || !Number.isFinite(rawHeight)) return;

    this.surface.resizeConversation(rawWidth, rawHeight);
  }

  selectChatFromRenderer(sender: WebContents, request: unknown): boolean {
    const win = this.win;
    if (!win || win.isDestroyed() || win.webContents !== sender) return false;
    if (this.snapshot.status !== 'ready') return false;
    if (!request || typeof request !== 'object') return false;
    const chatId = (request as { chatId?: unknown }).chatId;
    if (typeof chatId !== 'string' || !chatId.trim()) return false;
    if (chatId !== this.snapshot.invocation.chatId) {
      const { initialSubmission: _submission, ...invocation } = this.snapshot.invocation;
      this.snapshot = { ...this.snapshot, invocation };
    }
    this.selectedChatId = chatId;
    return true;
  }

  continueInDesktopFromRenderer(
    sender: WebContents,
    openChatInDesktop: (workspaceId: string, chatId: string) => void,
  ): boolean {
    const win = this.win;
    if (!win || win.isDestroyed() || win.webContents !== sender) return false;
    if (this.snapshot.status !== 'ready' || !this.selectedChatId) return false;
    const { workspaceId } = this.snapshot.invocation;
    const chatId = this.selectedChatId;
    this.hide();
    openChatInDesktop(workspaceId, chatId);
    return true;
  }

  private registerShortcut(
    accelerator: string,
    persistOnSuccess: boolean,
  ): GhostModeShortcutSettings {
    this.shortcutError = null;
    if (
      this.registeredAccelerator === accelerator
      && globalShortcut.isRegistered(accelerator)
    ) {
      if (persistOnSuccess) this.store.set('ghostModeShortcut', accelerator);
      return this.getShortcutSettings();
    }

    const previous = this.registeredAccelerator;
    try {
      const registered = globalShortcut.register(accelerator, () => this.toggle());
      if (registered) {
        if (previous && previous !== accelerator) globalShortcut.unregister(previous);
        this.registeredAccelerator = accelerator;
        if (persistOnSuccess) this.store.set('ghostModeShortcut', accelerator);
      } else {
        this.shortcutError = 'This shortcut is unavailable. Another application may be using it.';
      }
    } catch (error) {
      this.shortcutError = `This shortcut is invalid: ${errorMessage(error)}`;
    }
    return this.getShortcutSettings();
  }

  private enqueueInvocation(
    reuseExistingChat: boolean,
    view: GhostModeView = 'chat',
    initialSubmission?: GhostModeInvocation['initialSubmission'],
  ): Promise<GhostModeInvocation | null> {
    if (this.disposed || this.pendingInvocation) return Promise.resolve(null);
    const context: InvocationContext = {
      controller: new AbortController(),
      userId: this.orchestrator.getAuthenticatedUserId(),
      view,
      initialSubmission,
    };
    this.pendingInvocation = context.controller;
    return Promise.resolve()
      .then(() => this.performInvocation(reuseExistingChat, context))
      .then(() => this.isCurrent(context) && this.snapshot.status === 'ready'
        ? this.snapshot.invocation : null)
      .catch((error) => {
        log.warn('[ghost-mode] invocation failed:', error);
        return null;
      })
      .finally(() => {
        if (this.pendingInvocation === context.controller) this.pendingInvocation = null;
      });
  }

  private cancelInvocation(): void {
    this.pendingInvocation?.abort();
    this.pendingInvocation = null;
  }

  private isCurrent(context: InvocationContext): boolean {
    return !context.controller.signal.aborted
      && this.pendingInvocation === context.controller
      && this.orchestrator.getAuthenticatedUserId() === context.userId;
  }

  private async performInvocation(
    reuseExistingChat: boolean,
    context: InvocationContext,
  ): Promise<void> {
    if (!this.isCurrent(context)) return;
    if (!context.userId) {
      await this.showSnapshot({ status: 'error', message: 'Cairnly is still starting. Try Pet again in a moment.' }, context);
      return;
    }

    const previous = reuseExistingChat && this.snapshot.status === 'ready'
      && this.snapshot.invocation.userId === context.userId
      ? { ...this.snapshot.invocation, chatId: this.selectedChatId ?? this.snapshot.invocation.chatId }
      : null;
    const revealSnapshot: GhostModeSnapshot = previous
      ? { status: 'ready', invocation: previous }
      : { status: 'loading' };
    // Revalidate authentication and refresh the endpoint even when reusing a chat.
    const workspaceResult = this.ensureWorkspace(context).then(
      (value) => ({ ok: true as const, value }),
      (error: unknown) => ({ ok: false as const, error }),
    );
    await this.showSnapshot(revealSnapshot, context);

    if (!this.isCurrent(context)) return;
    const resolvedWorkspace = await workspaceResult;
    if (!this.isCurrent(context)) return;
    if (!resolvedWorkspace.ok || !resolvedWorkspace.value.runtimeUrl) {
      await this.showSnapshot({
        status: 'error',
        message: errorMessage(resolvedWorkspace.ok ? null : resolvedWorkspace.error),
      }, context);
      return;
    }
    const session = resolvedWorkspace.value;

    if (previous && previous.workspaceId === session.workspaceId) {
      const invocation: GhostModeInvocation = {
        ...previous,
        invocationId: randomUUID(),
        runtimeUrl: session.runtimeUrl!,
        chatId: this.selectedChatId ?? previous.chatId,
        initialSubmission: this.selectedChatId && this.selectedChatId !== previous.chatId
          ? undefined : previous.initialSubmission,
        createdAt: new Date().toISOString(),
      };
      await this.showSnapshot({ status: 'ready', invocation }, context);
      return;
    }

    try {
      const createdAt = new Date();
      const existingChat = reuseExistingChat
        ? await fetchLatestChat(session.runtimeUrl!, session.workspaceId)
        : null;
      if (!this.isCurrent(context)) return;
      const chat = existingChat ?? await createChat(
        session.runtimeUrl!,
        session.workspaceId,
        {
          title: `Pet chat · ${createdAt.toLocaleString([], {
            month: 'short',
            day: 'numeric',
            hour: 'numeric',
            minute: '2-digit',
          })}`,
          composerPreferences: AUTO_PREFERENCES,
        },
      );
      if (!this.isCurrent(context)) return;
      const invocation: GhostModeInvocation = {
        invocationId: randomUUID(),
        userId: context.userId,
        workspaceId: session.workspaceId,
        chatId: chat.chat_id,
        runtimeUrl: session.runtimeUrl!,
        createdAt: createdAt.toISOString(),
        ...(context.initialSubmission ? { initialSubmission: context.initialSubmission } : {}),
      };
      await this.showSnapshot({ status: 'ready', invocation }, context);
    } catch (error) {
      await this.showSnapshot({ status: 'error', message: errorMessage(error) }, context);
    }
  }

  private async ensureWorkspace(context: InvocationContext) {
    context.controller.signal.throwIfAborted();
    return this.ensureNoProjectWorkspace(context.controller.signal);
  }

  async ensureNoProjectWorkspace(signal?: AbortSignal) {
    const userId = this.orchestrator.getAuthenticatedUserId();
    if (!userId) throw new Error('Cairnly is still starting. Try again in a moment.');
    const workspacePath = join(runtimeHomePaths().cairnlyHome, PROJECTLESS_WORKSPACE_FOLDER);
    await mkdir(workspacePath, { recursive: true });
    signal?.throwIfAborted();
    if (userId !== this.orchestrator.getAuthenticatedUserId()) throw new Error('Account changed.');
    const session = await this.orchestrator.ensureBackgroundLocalWorkspace(
      workspacePath,
      GHOST_WORKSPACE_LABEL,
      { isProjectless: true },
    );
    if (userId !== this.orchestrator.getAuthenticatedUserId()) throw new Error('Account changed.');
    return session;
  }

  private async showSnapshot(snapshot: GhostModeSnapshot, context: InvocationContext): Promise<void> {
    if (!this.isCurrent(context)) return;
    if (!context.userId) {
      this.snapshot = snapshot;
      return;
    }
    const win = await this.surface.ready();
    if (!this.isCurrent(context) || !win || win.isDestroyed() || win.webContents.isDestroyed()) return;
    snapshot = { ...snapshot, view: context.view };
    // Workspace refresh must not resurrect an already-claimed prompt.
    if (snapshot.status === 'ready' && snapshot.invocation.initialSubmission?.id === this.claimedSubmissionId) {
      const { initialSubmission: _submission, ...invocation } = snapshot.invocation;
      snapshot = { ...snapshot, invocation };
    }
    this.snapshot = snapshot;
    this.selectedChatId = snapshot.status === 'ready' ? snapshot.invocation.chatId : null;
    win.webContents.send(IPC.ghostModeSnapshot, snapshot);
    if (snapshot.status === 'error' && context.initialSubmission) {
      // Only this still-current failed handoff may restore compact compose.
      // An IPC promise settling after dismissal must never reopen a panel.
      this.surface.setPanelFromRenderer(win.webContents, 'chat');
      this.onWindowVisibilityChanged(false);
      return;
    }
    this.surface.showConversation();
    this.onWindowVisibilityChanged(true);
  }
}

export { DEFAULT_GHOST_MODE_SHORTCUT };
