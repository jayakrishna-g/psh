/**
 * Desktop runtime registry around the shared `ChatStreamManager` from
 * `zod-runtime-bindings/stream-manager`.
 *
 * Renderer code uses browser-safe runtime-bindings subpaths; the package
 * barrel also exports Node lifecycle helpers.
 *
 * The desktop app keeps one manager per normalized runtime URL so local and
 * multiple SSH runtimes can remain connected concurrently.
 */

// Subpath imports — see comment above.
import { configureRuntimeAuthToken } from 'zod-runtime-bindings/runtime-auth';
import { isRuntimeUnauthorizedCode, isRuntimeVersionIncompatibleCode } from 'zod-runtime-bindings/api';
import { fetchChatWindow } from '@/lib/chat-hydration';
import { ChatStreamManager, isActiveStreamState } from 'zod-runtime-bindings/stream-manager';
import type {
  ChatTitleUpdatedPayload,
  SchedulerMetricPayload,
} from 'zod-runtime-bindings/socket';
import type {
  ChatHistoryPage,
  ChatRecord,
  ChatSummary,
  ComposerPreferences,
  SteerQueuedPromptResult,
} from 'zod-runtime-bindings/types';
import { reportIssue } from '@/features/issues/issue-store';
import { notificationCopy } from '@/features/notifications/notification-copy';
import { turnNotificationProducer } from '@/features/notifications/turn-notification-producer';
import { useChatStreamStore } from '@/features/chat/state/chat-stream-store';
import { chatStreamKey } from '@/features/chat/state/chat-stream-store';
import { turnOutputMeters } from '@/features/chat/state/turn-output-meters';
import { useActiveChatStore } from '@/state/active-chat-store';
import { StreamCoalescer } from '@/lib/stream-coalescer';
import { getElectronAPI, type WorkspaceSessionResult } from '@/lib/rpc';
import { findHostIdForRuntime } from '@/lib/remote-runtime-recovery';
import type {
	ChatStreamManagerOptions,
	ChatStatus,
	ChatStreamState,
	ChatUsage,
	PendingApproval,
	PendingApprovalCall,
	PendingInteraction,
	SendOptions,
	SendResult,
	ApprovalDecisionWire,
	QuestionDecisionWire,
	SchedulerRunCompletedPayload,
	SchedulerRunInputRequiredPayload,
	SchedulerTaskEventPayload,
} from 'zod-runtime-bindings/stream-manager';

export type {
	ChatStatus,
	ChatStreamState,
	ChatUsage,
	PendingApproval,
	PendingApprovalCall,
	PendingInteraction,
	SendOptions,
	SendResult,
	ApprovalDecisionWire,
	QuestionDecisionWire,
};

// Backwards-compatible aliases — keep existing call sites compiling while
// the renderer migrates to the new naming over time.
export type DesktopChatStatus = ChatStatus;
export type DesktopChatState = ChatStreamState;

export type DesktopChatTarget = {
	workspaceId: string;
	runtimeUrl: string;
	chatId: string;
};

export type DesktopChatTitleUpdatedEvent = ChatTitleUpdatedPayload & {
	runtimeUrl: string;
};

export type DesktopSchedulerMetricEvent = SchedulerMetricPayload & {
	runtimeUrl: string;
	/** Which runtime ran the job: this machine's, or one over SSH. */
	runtimeScope: 'local' | 'remote';
};

type RuntimeScope = 'local' | 'remote';

type RuntimeEntry = {
	runtimeUrl: string;
	scope: RuntimeScope;
	manager: ChatStreamManager;
	workspaceIdsByChatId: Map<string, Set<string>>;
	openChatPromises: Map<string, Promise<void>>;
	suspended: boolean;
};

type HostEndpoint = {
	runtimeUrl: string | null;
	runtimeTransportToken: string | null;
	generation: number;
	workspaceIds: string[];
};

type WorkspaceEndpoint = {
	hostId: string;
	runtimeUrl: string | null;
	generation: number;
};

export type DesktopStreamRegistryOptions = {
	createStreamManager?: (options: ChatStreamManagerOptions) => ChatStreamManager;
	checkRemoteHostHealth?: (hostId: string) => Promise<{ healthy: boolean }>;
	requestLocalAuthVerification?: () => void;
	autoConnectRemote?: boolean;
};

/**
 * Per-chat tiered coalescer at the renderer boundary. Wraps `onStateChange` /
 * `onClearAll` so that token-rate writes (~20–50/sec) are batched into at
 * most one Zustand `set()` per animation frame for visible chats, or per
 * 250ms for background-streaming chats.
 *
 * Visibility is read live from `useActiveChatStore.openedChatKeys` on every
 * event (a chat may close or open mid-stream). When a chat newly enters
 * `openedChatIds`, we drain its background buffer into the foreground flush
 * path so the user never sees stale content on focus.
 */
const streamTargets = new Map<string, { workspaceId: string; chatId: string }>();

const streamCoalescer = new StreamCoalescer({
	apply: (key, state) => {
		const target = streamTargets.get(key);
		if (!target) return;
		useChatStreamStore.getState().hydrateFromStreamState(
			target.workspaceId,
			target.chatId,
			state,
		);
	},
	isForeground: (key) =>
		useActiveChatStore.getState().openedChatKeys.has(key),
});

// A hidden page gets no frames: keep its chats on the timer, and catch up
// before the first frame when it shows again.
if (typeof document !== 'undefined') {
	document.addEventListener('visibilitychange', () => streamCoalescer.onVisibilityChange());
}

// Promotion: drain bg → fg when a chat newly enters any open pane. The
// subscriber lives for the lifetime of the renderer; no teardown needed
// because the active-chat store outlives any individual chat.
useActiveChatStore.subscribe((next, prev) => {
	if (next.openedChatKeys === prev.openedChatKeys) return;
	for (const key of next.openedChatKeys) {
		if (!prev.openedChatKeys.has(key)) {
			streamCoalescer.promoteForeground(key);
		}
	}
});

export class DesktopStreamRegistry {
	private localTransport: { runtimeUrl: string; token: string | null } | null = null;
	private readonly runtimes = new Map<string, RuntimeEntry>();
	private readonly remoteRuntimesByHostId = new Map<string, RuntimeEntry>();
	private readonly hostEndpoints = new Map<string, HostEndpoint>();
	private readonly workspaceConfigChangedListeners = new Set<() => void>();
	private readonly schedulerRunCompletedListeners = new Set<(data: SchedulerRunCompletedPayload) => void>();
	private readonly schedulerInputRequiredListeners = new Set<(data: SchedulerRunInputRequiredPayload) => void>();
	private readonly schedulerTaskEventListeners = new Set<(data: SchedulerTaskEventPayload) => void>();
	private readonly chatTitleUpdatedListeners = new Set<
		(event: DesktopChatTitleUpdatedEvent) => void
	>();
	private readonly schedulerMetricListeners = new Set<
		(event: DesktopSchedulerMetricEvent) => void
	>();
	private readonly endpointChangedListeners = new Set<() => void>();
	private readonly workspaceEndpoints = new Map<string, WorkspaceEndpoint>();
	private readonly remoteHealthChecks = new Map<string, Promise<void>>();
	private readonly createStreamManager: (options: ChatStreamManagerOptions) => ChatStreamManager;
	private readonly checkRemoteHostHealth: (hostId: string) => Promise<{ healthy: boolean }>;
	private readonly requestLocalAuthVerification: () => void;
	private readonly autoConnectRemote: boolean;
	private localRuntimeUrl: string | null = null;
	private sessionGeneration = 0;

	constructor(options: DesktopStreamRegistryOptions = {}) {
		this.createStreamManager = options.createStreamManager
			?? ((managerOptions) => new ChatStreamManager(managerOptions));
		this.checkRemoteHostHealth = options.checkRemoteHostHealth
			?? ((hostId) => getElectronAPI().checkRemoteHostHealth(hostId));
		this.requestLocalAuthVerification = options.requestLocalAuthVerification
			?? (() => getElectronAPI().sendMessage({ type: 'verifyAuth' }));
		this.autoConnectRemote = options.autoConnectRemote ?? true;
	}

	private normalizeRuntimeUrl(runtimeUrl: string): string {
		return runtimeUrl.replace(/\/+$/, '');
	}

	private bind(entry: RuntimeEntry, target: DesktopChatTarget): string {
		const workspaceIds = entry.workspaceIdsByChatId.get(target.chatId) ?? new Set<string>();
		workspaceIds.add(target.workspaceId);
		entry.workspaceIdsByChatId.set(target.chatId, workspaceIds);
		const key = chatStreamKey(target.workspaceId, target.chatId);
		streamTargets.set(key, { workspaceId: target.workspaceId, chatId: target.chatId });
		return key;
	}

	private createRuntime(runtimeUrl: string, scope: RuntimeScope): RuntimeEntry {
		let entry!: RuntimeEntry;
		const manager = this.createStreamManager({
			onStateChange: (chatId, state) => {
				const workspaceIds = entry.workspaceIdsByChatId.get(chatId);
				if (!workspaceIds) return;
				for (const workspaceId of workspaceIds) {
					const key = chatStreamKey(workspaceId, chatId);
					streamTargets.set(key, { workspaceId, chatId });
					turnNotificationProducer.observe(workspaceId, chatId, state);
					turnOutputMeters.observe(workspaceId, chatId, state);
					streamCoalescer.receive(key, state, () => {
						useChatStreamStore.getState().clearChat(workspaceId, chatId);
					});
				}
			},
			loadChatRecord: async (chatId) => {
				// Every workspace view of a chat reads the same Runtime record.
				const workspaceId = entry.workspaceIdsByChatId.get(chatId)?.values().next().value;
				return workspaceId ? fetchChatWindow(entry.runtimeUrl, workspaceId, chatId) : null;
			},
			onClearAll: () => {
				for (const [chatId, workspaceIds] of entry.workspaceIdsByChatId) {
					for (const workspaceId of workspaceIds) {
						const key = chatStreamKey(workspaceId, chatId);
						streamCoalescer.drop(key);
						streamTargets.delete(key);
						turnOutputMeters.forget(key);
						useChatStreamStore.getState().clearChat(workspaceId, chatId);
					}
				}
			},
			onConnectionError: (error) => this.handleConnectionError(entry, error),
			onDisconnect: () => this.handleSocketDisconnect(entry),
			onMcpError: (data) => {
				void reportIssue({
					dedupeKey: data.server
						? `mcp:${issueKeyPart(entry.runtimeUrl)}:${issueKeyPart(data.server)}`
						: `mcp:${issueKeyPart(entry.runtimeUrl)}:unknown`,
					source: 'mcp',
					severity: 'warning',
					title: notificationCopy.runtime.toolServerFailedTitle(data.server ?? null),
					message: data.error || notificationCopy.runtime.toolServerErrorMessage,
					details: { ...data, runtimeUrl: entry.runtimeUrl, diagnosticOnly: true },
					presentation: { surface: 'diagnostic' },
					retryable: true,
					actions: [{ id: 'issue.dismiss', label: notificationCopy.common.dismiss }],
				});
			},
			onWorkspaceConfigChanged: () => {
				for (const listener of this.workspaceConfigChangedListeners) listener();
			},
			onSchedulerRunCompleted: (data) => {
				for (const listener of this.schedulerRunCompletedListeners) listener(data);
			},
			onSchedulerRunInputRequired: (data) => {
				for (const listener of this.schedulerInputRequiredListeners) listener(data);
			},
			onSchedulerTaskEvent: (data) => {
				for (const listener of this.schedulerTaskEventListeners) listener(data);
			},
			onChatTitleUpdated: (data) => {
				// The runtime named a chat from its first prompt. A loaded chat's
				// header, tabs and notices read its stream state, so it takes the
				// name at once; listeners refresh the lists.
				const { chat } = entry.manager.getState(data.chat_id);
				if (chat && chat.title !== data.title) {
					entry.manager.updateChat(data.chat_id, { ...chat, title: data.title });
				}
				const event = { ...data, runtimeUrl: entry.runtimeUrl };
				for (const listener of this.chatTitleUpdatedListeners) listener(event);
			},
			onSchedulerMetric: (data) => {
				const event = { ...data, runtimeUrl: entry.runtimeUrl, runtimeScope: entry.scope };
				for (const listener of this.schedulerMetricListeners) listener(event);
			},
			onStreamError: () => this.handleStreamError(),
		});
		entry = {
			runtimeUrl,
			scope,
			manager,
			workspaceIdsByChatId: new Map(),
			openChatPromises: new Map(),
			suspended: false,
		};
		this.runtimes.set(runtimeUrl, entry);
		return entry;
	}

	private getRuntime(runtimeUrl: string, scope?: RuntimeScope): RuntimeEntry {
		const normalized = this.normalizeRuntimeUrl(runtimeUrl);
		const existing = this.runtimes.get(normalized);
		if (existing) {
			if (scope === 'local') existing.scope = 'local';
			return existing;
		}
		return this.createRuntime(normalized, scope ?? (normalized === this.localRuntimeUrl ? 'local' : 'remote'));
	}

	private getTargetRuntime(target: DesktopChatTarget): RuntimeEntry {
		const entry = this.getRuntime(target.runtimeUrl);
		this.bind(entry, target);
		return entry;
	}

	private async ensureConnected(entry: RuntimeEntry): Promise<void> {
		await entry.manager.connect(entry.runtimeUrl);
	}

	private openRuntimeChat(entry: RuntimeEntry, chatId: string): Promise<void> {
		const existing = entry.openChatPromises.get(chatId);
		if (existing) return existing;
		const opening = (async () => {
			await this.ensureConnected(entry);
			await entry.manager.openChat(chatId);
		})();
		entry.openChatPromises.set(chatId, opening);
		void opening.finally(() => {
			if (entry.openChatPromises.get(chatId) === opening) {
				entry.openChatPromises.delete(chatId);
			}
		}).catch(() => {});
		return opening;
	}

	private handleSocketDisconnect(entry: RuntimeEntry): void {
		if (entry.scope !== 'remote') return;
		// Deliberate endpoint replacement removes the old URL mapping before
		// closing its socket, so only unexpected transport drops reach main.
		if (this.runtimes.get(entry.runtimeUrl) !== entry) return;
		this.probeRemoteRuntime(entry.runtimeUrl);
	}

	private probeRemoteRuntime(requestUrl: string): boolean {
		const hostId = findHostIdForRuntime(requestUrl, this.hostEndpoints);
		if (!hostId) return false;
		if (this.remoteHealthChecks.has(hostId)) return true;
		const check = this.checkRemoteHostHealth(hostId)
			.then(() => {})
			.catch(() => {
				// Periodic health monitoring remains authoritative and will
				// retry even if this acceleration probe itself cannot run.
			})
			.finally(() => {
				if (this.remoteHealthChecks.get(hostId) === check) {
					this.remoteHealthChecks.delete(hostId);
				}
			});
		this.remoteHealthChecks.set(hostId, check);
		return true;
	}

	private suspendRemoteRuntime(hostId: string, runtimeUrl: string): void {
		const normalized = this.normalizeRuntimeUrl(runtimeUrl);
		const entry = this.remoteRuntimesByHostId.get(hostId)
			?? this.runtimes.get(normalized);
		if (!entry || entry.scope !== 'remote') return;
		this.runtimes.delete(normalized);
		entry.openChatPromises.clear();
		if (!entry.suspended) {
			entry.manager.disconnect({ preserveState: true });
			entry.suspended = true;
		}
		this.remoteRuntimesByHostId.set(hostId, entry);
	}

	private bindRemoteRuntime(hostId: string, runtimeUrl: string): RuntimeEntry {
		const normalized = this.normalizeRuntimeUrl(runtimeUrl);
		const existingForUrl = this.runtimes.get(normalized);
		const entry = this.remoteRuntimesByHostId.get(hostId)
			?? existingForUrl
			?? this.createRuntime(normalized, 'remote');
		if (entry.runtimeUrl !== normalized) {
			this.runtimes.delete(entry.runtimeUrl);
			entry.openChatPromises.clear();
			if (!entry.suspended) {
				entry.manager.disconnect({ preserveState: true });
			}
			entry.runtimeUrl = normalized;
		}
		entry.scope = 'remote';
		entry.suspended = false;
		this.runtimes.set(normalized, entry);
		this.remoteRuntimesByHostId.set(hostId, entry);
		return entry;
	}

	private warmRemoteRuntime(hostId: string, entry: RuntimeEntry, generation: number): void {
		if (!this.autoConnectRemote) return;
		void this.ensureConnected(entry)
			.then(async () => {
				const endpoint = this.hostEndpoints.get(hostId);
				if (
					!endpoint
					|| endpoint.generation !== generation
					|| endpoint.runtimeUrl !== entry.runtimeUrl
				) {
					return;
				}
				await Promise.allSettled(
					[...entry.workspaceIdsByChatId.keys()]
						.map((chatId) => this.openRuntimeChat(entry, chatId)),
				);
			})
			.catch(() => {
				// The manager reports the scoped connection error and Socket.IO
				// keeps retrying while main verifies the host health.
			});
	}

	private handleStreamError(): void {
		// Stream failures can come from an expired Zod session or the selected
		// model provider. Electron main validates the local session before
		// deciding whether to sign out.
		this.requestLocalAuthVerification();
	}

	private handleConnectionError(
		entry: RuntimeEntry,
		error: { code?: string; message?: string; data?: unknown; stack?: string },
	): void {
		if (entry.scope === 'local' && isRuntimeVersionIncompatibleCode(error.code)) {
			getElectronAPI().reportVersionIncompatible(error.message || notificationCopy.updates.outOfDate);
			return;
		}
		if (entry.scope === 'local' && isRuntimeUnauthorizedCode(error.code)) {
			this.requestLocalAuthVerification();
			return;
		}
		if (
			entry.scope === 'remote'
			&& (isRuntimeUnauthorizedCode(error.code) || isRuntimeVersionIncompatibleCode(error.code))
			&& this.reconnectRemoteRuntime(entry.runtimeUrl)
			) {
				return;
			}
			if (entry.scope === 'remote') {
				this.probeRemoteRuntime(entry.runtimeUrl);
			}
			void reportIssue({
			dedupeKey: `socket:runtime-connection:${issueKeyPart(entry.runtimeUrl)}`,
			source: 'socket',
			severity: 'error',
			title: notificationCopy.runtime.connectionFailedTitle,
			message: error.message || notificationCopy.runtime.connectionFailedMessage,
			details: {
				runtimeUrl: entry.runtimeUrl,
				runtimeScope: entry.scope,
				code: error.code,
				data: error.data,
				stack: error.stack,
				diagnosticOnly: true,
			},
			presentation: { surface: 'diagnostic' },
			retryable: true,
			actions: entry.scope === 'local'
				? [
					{ id: 'runtime.restart', label: notificationCopy.runtime.restartRuntime },
					{ id: 'diagnostics.copy', label: notificationCopy.runtime.copyDiagnostics },
				]
				: [{ id: 'issue.dismiss', label: notificationCopy.common.dismiss }],
		});
	}

	configureLocalRuntimeConnection(runtimeUrl: string | null, token: string | null): void {
		const normalized = runtimeUrl ? this.normalizeRuntimeUrl(runtimeUrl) : null;
		const previous = this.localTransport;
		if (previous?.runtimeUrl === normalized && previous.token === token) return;
		const retained = normalized && normalized === this.localRuntimeUrl
			? this.runtimes.get(normalized)
			: undefined;
		if (previous) {
			if (retained) {
				retained.openChatPromises.clear();
				retained.manager.disconnect({ preserveState: true });
			} else {
				this.disconnectRuntime(previous.runtimeUrl);
			}
			configureRuntimeAuthToken(null, previous.runtimeUrl);
		}
		this.localTransport = normalized ? { runtimeUrl: normalized, token } : null;
		if (normalized) configureRuntimeAuthToken(token, normalized);
		if (retained) {
			const connection = this.localTransport;
			void this.ensureConnected(retained).then(async () => {
				if (this.localTransport !== connection) return;
				await Promise.allSettled([...retained.workspaceIdsByChatId.keys()]
					.map(chatId => this.openRuntimeChat(retained, chatId)));
			}).catch(() => { /* The manager reports scoped connection errors. */ });
		}
	}

	setLocalRuntimeUrl(runtimeUrl: string | null): void {
		const normalized = runtimeUrl ? this.normalizeRuntimeUrl(runtimeUrl) : null;
		if (this.localRuntimeUrl && this.localRuntimeUrl !== normalized) {
			this.disconnectRuntime(this.localRuntimeUrl);
		}
		this.localRuntimeUrl = normalized;
		if (normalized) {
			const entry = this.getRuntime(normalized, 'local');
			void this.ensureConnected(entry).catch(() => {
				// The manager reports the scoped connection error.
			});
		}
	}

	updateHostEndpoint(state: {
		hostId: string;
		runtimeUrl: string | null;
		runtimeTransportToken: string | null;
		generation: number;
		workspaceIds: string[];
	}): void {
		const runtimeUrl = state.runtimeUrl && state.runtimeTransportToken
			? this.normalizeRuntimeUrl(state.runtimeUrl)
			: null;
		const previous = this.hostEndpoints.get(state.hostId);
		if (previous && state.generation < previous.generation) return;
		const endpointChanged = Boolean(previous && (
			previous.runtimeUrl !== runtimeUrl
			|| previous.runtimeTransportToken !== state.runtimeTransportToken
			|| previous.generation !== state.generation
		));
		if (endpointChanged && previous?.runtimeUrl) {
			this.suspendRemoteRuntime(state.hostId, previous.runtimeUrl);
			configureRuntimeAuthToken(null, previous.runtimeUrl);
		}
		if (runtimeUrl && state.runtimeTransportToken) {
			configureRuntimeAuthToken(state.runtimeTransportToken, runtimeUrl);
		}
		const nextWorkspaceIds = new Set(state.workspaceIds);
		for (const workspaceId of previous?.workspaceIds ?? []) {
			const binding = this.workspaceEndpoints.get(workspaceId);
			if (!nextWorkspaceIds.has(workspaceId) && binding?.hostId === state.hostId) {
				this.workspaceEndpoints.delete(workspaceId);
			}
		}
		for (const workspaceId of state.workspaceIds) {
			this.workspaceEndpoints.set(workspaceId, {
				hostId: state.hostId,
				runtimeUrl,
				generation: state.generation,
			});
		}
		this.hostEndpoints.set(state.hostId, {
			runtimeUrl,
			runtimeTransportToken: runtimeUrl ? state.runtimeTransportToken : null,
			generation: state.generation,
			workspaceIds: [...state.workspaceIds],
		});
		if (state.workspaceIds.length === 0) {
			const orphaned = this.remoteRuntimesByHostId.get(state.hostId);
			if (orphaned) {
				this.runtimes.delete(orphaned.runtimeUrl);
				this.remoteRuntimesByHostId.delete(state.hostId);
				orphaned.openChatPromises.clear();
				orphaned.manager.disconnect();
			}
		} else if (runtimeUrl) {
			const entry = this.bindRemoteRuntime(state.hostId, runtimeUrl);
			this.warmRemoteRuntime(state.hostId, entry, state.generation);
		}
		const workspaceSetChanged = !sameStringSet(previous?.workspaceIds ?? [], state.workspaceIds);
		if (endpointChanged || workspaceSetChanged) {
			for (const listener of this.endpointChangedListeners) listener();
		}
	}

	updateWorkspaceSession(session: Pick<
		WorkspaceSessionResult,
		| 'workspaceId'
		| 'kind'
		| 'hostId'
		| 'runtimeUrl'
		| 'runtimeTransportToken'
		| 'generation'
		| 'workspaceIds'
	>): void {
		if (session.kind !== 'ssh' || !session.hostId) return;
		this.updateHostEndpoint({
			hostId: session.hostId,
			runtimeUrl: session.runtimeUrl,
			runtimeTransportToken: session.runtimeTransportToken,
			generation: session.generation,
			workspaceIds: session.workspaceIds,
		});
	}

	watchWorkspaceFiles(
		workspaceId: string,
		runtimeUrl: string,
		listener: (event: import('zod-runtime-bindings/socket').WorkspaceFilesChangedPayload) => void,
	): () => void {
		const entry = this.getRuntime(runtimeUrl);
		const stop = entry.manager.watchWorkspaceFiles(workspaceId, listener);
		void this.ensureConnected(entry).catch(() => {
			// Connection recovery and diagnostics belong to the runtime registry.
		});
		return stop;
	}

	subscribeEndpointChanges = (listener: () => void): (() => void) => {
		this.endpointChangedListeners.add(listener);
		return () => this.endpointChangedListeners.delete(listener);
	};

	getWorkspaceEndpointGeneration(workspaceId: string): number {
		return this.workspaceEndpoints.get(workspaceId)?.generation ?? 0;
	}

	/** Full-pool teardown invalidates in-flight work even if a URL is reused. */
	getSessionGeneration(): number {
		return this.sessionGeneration;
	}

	reconnectRemoteRuntime(requestUrl: string): boolean {
		const hostId = findHostIdForRuntime(requestUrl, this.hostEndpoints);
		if (!hostId) return false;
		void getElectronAPI().connectRemoteHost(hostId)
			.then((connection) => {
				this.updateHostEndpoint(connection);
			})
			.catch(() => {
				// The host registry publishes unreachable state and owns retries.
			});
		return true;
	}

	/**
	 * Whether work begun for `target` now may still write to it later: no
	 * sign-out or pool teardown since, and the workspace still points at the
	 * same runtime. For async reads that apply their result to the store.
	 */
	captureTargetOwnership(target: DesktopChatTarget): () => boolean {
		const session = this.sessionGeneration;
		const endpoint = this.getWorkspaceEndpointGeneration(target.workspaceId);
		return () => session === this.sessionGeneration && this.isTargetCurrent(target, endpoint);
	}

	/**
	 * Whether a read begun now may still replace the chat's state as it is
	 * when the read lands: nothing changed it meanwhile (no live event: a
	 * prompt, a turn's rows, an approval, task state) and no turn is running.
	 */
	captureTranscript(target: DesktopChatTarget): () => boolean {
		const state = this.getState(target);
		return () => {
			const now = this.getState(target);
			return now === state && !isActiveStreamState(now);
		};
	}

	isTargetCurrent(target: DesktopChatTarget, generation: number): boolean {
		const runtimeUrl = this.normalizeRuntimeUrl(target.runtimeUrl);
		const remote = this.workspaceEndpoints.get(target.workspaceId);
		if (remote) {
			return remote.generation === generation && remote.runtimeUrl === runtimeUrl;
		}
		return generation === 0 && (!this.localRuntimeUrl || this.localRuntimeUrl === runtimeUrl);
	}

	onWorkspaceConfigChanged(listener: () => void): () => void {
		this.workspaceConfigChangedListeners.add(listener);
		return () => this.workspaceConfigChangedListeners.delete(listener);
	}

	onSchedulerRunCompleted(listener: (data: SchedulerRunCompletedPayload) => void): () => void {
		this.schedulerRunCompletedListeners.add(listener);
		return () => this.schedulerRunCompletedListeners.delete(listener);
	}

	onSchedulerRunInputRequired(listener: (data: SchedulerRunInputRequiredPayload) => void): () => void {
		this.schedulerInputRequiredListeners.add(listener);
		return () => this.schedulerInputRequiredListeners.delete(listener);
	}

	onSchedulerTaskEvent(listener: (data: SchedulerTaskEventPayload) => void): () => void {
		this.schedulerTaskEventListeners.add(listener);
		return () => this.schedulerTaskEventListeners.delete(listener);
	}

	onChatTitleUpdated(
		listener: (event: DesktopChatTitleUpdatedEvent) => void,
	): () => void {
		this.chatTitleUpdatedListeners.add(listener);
		return () => this.chatTitleUpdatedListeners.delete(listener);
	}

	/** Metric samples from any connected runtime's scheduler jobs. */
	onSchedulerMetric(
		listener: (event: DesktopSchedulerMetricEvent) => void,
	): () => void {
		this.schedulerMetricListeners.add(listener);
		return () => this.schedulerMetricListeners.delete(listener);
	}

	async openChat(target: DesktopChatTarget): Promise<void> {
		const entry = this.getTargetRuntime(target);
		await this.openRuntimeChat(entry, target.chatId);
	}

	getState(target: DesktopChatTarget): ChatStreamState {
		return this.getTargetRuntime(target).manager.getState(target.chatId);
	}

	applyCompactionEvent(target: DesktopChatTarget, event: Parameters<ChatStreamManager['applyCompactionEvent']>[1]): void {
		this.getTargetRuntime(target).manager.applyCompactionEvent(target.chatId, event);
	}

	hydrateFromRecord(target: DesktopChatTarget, record: ChatRecord, options?: { keepNewer?: boolean; replaceEarlier?: boolean }): void {
		this.getTargetRuntime(target).manager.hydrateFromRecord(target.chatId, record, options);
	}

	/** Earlier turns fetched with `before`; false when the chat's window moved meanwhile. */
	prependHistory(target: DesktopChatTarget, before: string, page: ChatHistoryPage): boolean {
		return this.getTargetRuntime(target).manager.prependHistory(target.chatId, before, page);
	}


	updateChat(target: DesktopChatTarget, chat: ChatSummary): void {
		this.getTargetRuntime(target).manager.updateChat(target.chatId, chat);
	}

	async send(
		target: DesktopChatTarget,
		prompt: string,
		composerPreferences: ComposerPreferences,
		opts: SendOptions = {},
	): Promise<SendResult> {
		const entry = this.getTargetRuntime(target);
		// Prime the socket synchronously, but let ChatStreamManager.submitPrompt() own
		// the await. It publishes the optimistic user/assistant turn before its
		// internal room join, keeping connection latency off the visual path.
		void this.ensureConnected(entry).catch(() => {});
		return entry.manager.submitPrompt(target.chatId, prompt, composerPreferences, opts);
	}

	async steerQueuedPrompt(target: DesktopChatTarget, queueId: string): Promise<SteerQueuedPromptResult> {
        const entry = this.getTargetRuntime(target);
        await this.ensureConnected(entry);
        return entry.manager.steerQueuedPrompt(target.chatId, queueId);
    }

	async removeQueuedPrompt(target: DesktopChatTarget, queueId: string): Promise<boolean> {
		const entry = this.getTargetRuntime(target);
		await this.ensureConnected(entry);
		return entry.manager.removeQueuedPrompt(target.chatId, queueId);
	}

	async resumePromptQueue(target: DesktopChatTarget): Promise<boolean> {
		const entry = this.getTargetRuntime(target);
		await this.ensureConnected(entry);
		return entry.manager.resumePromptQueue(target.chatId);
	}

	cancel(target: DesktopChatTarget): void {
		this.getTargetRuntime(target).manager.cancel(target.chatId);
	}

	/** Transfer the execution on its workspace's selected Runtime endpoint. */
	async backgroundForeground(target: DesktopChatTarget, execId: string): Promise<boolean> {
		const entry = this.getTargetRuntime(target);
		await this.ensureConnected(entry);
		return entry.manager.backgroundForeground(target.chatId, execId);
	}

	/** Kill one background shell and wait for the Runtime acknowledgement. */
    async stopTask(target: DesktopChatTarget, taskId: string): Promise<boolean> {
        const entry = this.getTargetRuntime(target);
        await this.ensureConnected(entry);
        return entry.manager.stopTask(target.chatId, taskId);
    }

	async cancelTaskMonitor(target: DesktopChatTarget, taskId: string): Promise<boolean> {
        const entry = this.getTargetRuntime(target);
        await this.ensureConnected(entry);
        return entry.manager.cancelTaskMonitor(target.chatId, taskId);
    }

	async killBackgroundTask(target: DesktopChatTarget, shellId: string): Promise<boolean> {
		const entry = this.getTargetRuntime(target);
		await this.ensureConnected(entry);
		return entry.manager.killBackgroundTask(target.chatId, shellId);
	}

	clearChat(target: DesktopChatTarget): void {
		const entry = this.getTargetRuntime(target);
		const workspaceIds = entry.workspaceIdsByChatId.get(target.chatId);
		workspaceIds?.delete(target.workspaceId);
		if (!workspaceIds || workspaceIds.size === 0) {
			entry.workspaceIdsByChatId.delete(target.chatId);
			entry.manager.clearChat(target.chatId);
		}
		const key = chatStreamKey(target.workspaceId, target.chatId);
		streamCoalescer.drop(key);
		streamTargets.delete(key);
		turnOutputMeters.forget(key);
		useChatStreamStore.getState().clearChat(target.workspaceId, target.chatId);
	}

	respondToApproval(
		target: DesktopChatTarget,
		requestId: string,
		decisions: Record<string, ApprovalDecisionWire>,
		answers: Record<string, QuestionDecisionWire> = {},
	): void {
		this.getTargetRuntime(target).manager.respondToApproval(
			target.chatId,
			requestId,
			decisions,
			answers,
		);
	}

	respondToElicitation(
		target: DesktopChatTarget,
		elicitationId: string,
		action: 'accept' | 'decline' | 'cancel',
		content?: Record<string, unknown>,
	): void {
		this.getTargetRuntime(target).manager.respondToElicitation(elicitationId, action, content);
	}

	disconnectRuntime(runtimeUrl: string): void {
		const normalized = this.normalizeRuntimeUrl(runtimeUrl);
		const entry = this.runtimes.get(normalized);
		if (!entry) return;
		this.runtimes.delete(normalized);
		entry.openChatPromises.clear();
		entry.manager.disconnect();
		if (entry.scope === 'remote') {
			for (const [hostId, remoteEntry] of this.remoteRuntimesByHostId) {
				if (remoteEntry === entry) this.remoteRuntimesByHostId.delete(hostId);
			}
		}
	}

	disconnectAll(): void {
		this.sessionGeneration += 1;
		const entries = new Set([
			...this.runtimes.values(),
			...this.remoteRuntimesByHostId.values(),
		]);
		this.runtimes.clear();
		this.remoteRuntimesByHostId.clear();
		for (const entry of entries) {
			entry.openChatPromises.clear();
			entry.manager.disconnect();
			if (entry.scope === 'remote') {
				configureRuntimeAuthToken(null, entry.runtimeUrl);
			}
		}
		for (const endpoint of this.hostEndpoints.values()) {
			if (endpoint.runtimeUrl) configureRuntimeAuthToken(null, endpoint.runtimeUrl);
		}
		this.hostEndpoints.clear();
		this.workspaceEndpoints.clear();
		this.remoteHealthChecks.clear();
		this.localRuntimeUrl = null;
		streamCoalescer.dropAll();
		streamTargets.clear();
		turnOutputMeters.reset();
		useChatStreamStore.getState().clearAll();
	}
}

export const desktopStreamRegistry = new DesktopStreamRegistry();

/** @deprecated Use desktopStreamRegistry; retained for incremental consumers. */
export const desktopStreamManager = desktopStreamRegistry;

function issueKeyPart(value: string): string {
	return value.toLowerCase().replace(/[^a-z0-9._-]+/g, '-').replace(/^-+|-+$/g, '') || 'unknown';
}

function sameStringSet(left: readonly string[], right: readonly string[]): boolean {
	if (left.length !== right.length) return false;
	const values = new Set(left);
	return right.every((value) => values.has(value));
}
