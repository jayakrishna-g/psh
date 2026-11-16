/**
 * Resumable session layer on top of ChatSocket.
 *
 * Handles:
 * - Join with active-stream detection
 * - Prompt submission with stream_id tracking
 * - Reconnect → snapshot hydration → queued-live reconciliation
 * - Dedupe by stream_id + seq
 * - Terminal detection (done / error)
 * - Cancel and elicitation forwarding
 *
 * Clients (CLI, VSCode, Web) use this instead of wiring raw socket events.
 */

import type {
	ChatSocket,
	ChatEventHandler,
	PromptOptions,
	ApprovalDecisionWire,
	QuestionDecisionWire,
} from './socket.js';
import type { StructuredMessageBuilder, StructuredMessage } from '../chat/structured.js';
import type {
	JoinChatAck,
	PromptAck,
	RuntimeStreamEvent,
	StreamSnapshotPayload,
} from '../core/types.js';

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export type SessionStatus = 'idle' | 'streaming' | 'resuming' | 'done' | 'error';

export type SessionChangeCallback = (
	messages: StructuredMessage[],
	event?: RuntimeStreamEvent,
) => void;

// ---------------------------------------------------------------------------
// ResumableSession
// ---------------------------------------------------------------------------

export class ResumableSession {
	private socket: ChatSocket;
	private chatId: string;
	private builder: StructuredMessageBuilder;

	private streamId: string | null = null;
	private lastSeq = -1;
	private _status: SessionStatus = 'idle';
	private liveQueue: Array<{ event: string; data: Record<string, unknown> }> = [];
	private handler: ChatEventHandler | null = null;
	// Set when the server auto-emits stream_snapshot during join_chat (new
	// server path). Lets join() skip the redundant explicit resume() call.
	// Reset on every fresh join().
	private autoSnapshotApplied = false;

	/** Called on every state change with the current messages. */
	onChange: SessionChangeCallback | null = null;

	/** Resolves when the stream reaches a terminal state (done / error). */
	private terminalResolve: (() => void) | null = null;
	private terminalPromise: Promise<void> | null = null;

	constructor(
		socket: ChatSocket,
		chatId: string,
		builder: StructuredMessageBuilder,
	) {
		this.socket = socket;
		this.chatId = chatId;
		this.builder = builder;
	}

	// -----------------------------------------------------------------
	// Public API
	// -----------------------------------------------------------------

	get status(): SessionStatus {
		return this._status;
	}

	get messages(): StructuredMessage[] {
		return this.builder.getMessages();
	}

	/**
	 * Join the chat room. If the server reports an active stream:
	 *
	 *   - **New servers** auto-emit a `stream_snapshot` event to the joining
	 *     sid before returning the join_chat ack. By the time `joinChat()`
	 *     resolves, `onStreamEvent('stream_snapshot', ...)` has already
	 *     hydrated the builder and set `autoSnapshotApplied = true`.
	 *   - **Older servers** don't emit on join. We fall back to an explicit
	 *     `resume()` round-trip if no auto-snapshot was applied.
	 *
	 * Either way the client ends up with the current snapshot before any
	 * subsequent live events are processed.
	 */
	async join(): Promise<JoinChatAck> {
		this.autoSnapshotApplied = false;
		this.attachHandler();
		const ack = await this.socket.joinChat(this.chatId);
		if (ack.active_stream_id) {
			this.streamId = ack.active_stream_id;
			if (!this.autoSnapshotApplied) {
				// Old-server fallback path.
				await this.resume();
			}
		}
		return ack;
	}

	/**
	 * Send a new prompt. Returns the ack (includes stream_id).
	 */
	async sendPrompt(prompt: string, opts?: PromptOptions): Promise<PromptAck> {
		this._status = 'streaming';
		this.lastSeq = -1;
		this.liveQueue = [];
		this.terminalPromise = new Promise<void>((resolve) => {
			this.terminalResolve = resolve;
		});

		const ack = await this.socket.sendPrompt(this.chatId, prompt, opts);
		if (ack.stream_id) {
			this.streamId = ack.stream_id;
		}
		if (!ack.accepted) {
			this._status = 'error';
			this.terminalResolve?.();
		}
		return ack;
	}

	/**
	 * Resume an in-flight stream after reconnection.
	 *
	 * 1. Starts queuing live events
	 * 2. Requests snapshot from server
	 * 3. Hydrates builder from snapshot
	 * 4. Flushes queued events (dropping seq <= snapshot.seq)
	 * 5. Continues live
	 */
	async resume(): Promise<void> {
		if (!this.streamId) return;
		this._status = 'resuming';
		this.liveQueue = [];
		this.terminalPromise = new Promise<void>((resolve) => {
			this.terminalResolve = resolve;
		});

		const ack = await this.socket.resumeStream(
			this.chatId,
			this.streamId,
			this.lastSeq > 0 ? this.lastSeq : null,
		);

		if (ack.status === 'snapshot' && ack.snapshot) {
			this.hydrateFromSnapshot(ack.snapshot);
			this.lastSeq = ack.snapshot.seq;
			this._status = 'streaming';

			// Flush queued events that arrived while we were requesting the snapshot.
			const queued = this.liveQueue;
			this.liveQueue = [];
			for (const item of queued) {
				this.processEvent(item.event, item.data);
			}

			this.notifyChange();
		} else if (ack.status === 'completed' && ack.snapshot) {
			// Stream finished while we were disconnected.  Hydrate the
			// terminal snapshot so the client shows the final state.
			this.hydrateFromSnapshot(ack.snapshot);
			this.lastSeq = ack.snapshot.seq;
			this._status = 'done';
			this.notifyChange();
			this.terminalResolve?.();
		} else if (ack.status === 'interrupted') {
			this._status = 'error';
			this.terminalResolve?.();
		} else {
			// no_active_stream
			this._status = 'idle';
			this.terminalResolve?.();
		}
	}

	/** Cancel the current stream. */
	cancel(): void {
		this.socket.cancel(this.chatId);
	}

	/** Respond to an elicitation request. */
	respondToElicitation(
		elicitationId: string,
		action: 'accept' | 'decline' | 'cancel',
		content?: Record<string, unknown>,
	): void {
		this.socket.respondToElicitation(elicitationId, action, content);
		this.builder.updateElicitationState(elicitationId, action === 'accept' ? 'accepted' : action === 'decline' ? 'declined' : 'cancelled');
		this.notifyChange();
	}

	/** Respond to a runtime tool approval request. */
	respondToApproval(
		requestId: string,
		decisions: Record<string, ApprovalDecisionWire>,
		answers: Record<string, QuestionDecisionWire> = {},
	): void {
		this.socket.respondToApproval(requestId, decisions, answers);
	}

	/**
	 * Wait for the stream to reach terminal state.
	 * Resolves when done or error is received.
	 */
	async waitForTerminal(): Promise<void> {
		if (this._status === 'done' || this._status === 'error' || this._status === 'idle') {
			return;
		}
		await this.terminalPromise;
	}

	/** Detach the event handler and clean up. */
	dispose(): void {
		this.detachHandler();
		this.terminalResolve?.();
	}

	// -----------------------------------------------------------------
	// Internal event handling
	// -----------------------------------------------------------------

	private attachHandler(): void {
		if (this.handler) return;
		this.handler = (eventName: string, data: Record<string, unknown>) => {
			this.onStreamEvent(eventName, data);
		};
		this.socket.onChatEvent(this.chatId, this.handler);
	}

	private detachHandler(): void {
		if (this.handler) {
			this.socket.offChatEvent(this.chatId, this.handler);
			this.handler = null;
		}
	}

	private onStreamEvent(eventName: string, data: Record<string, unknown>): void {
		// Snapshot is the trusted ground truth. Server emits it:
		//   1. Auto on join_chat when an active stream exists (new server path)
		//   2. In response to an explicit resume_stream call (legacy path,
		//      handled inside resume() via the ack — not via this handler)
		// Either way: replace local state, adopt seq as high-water mark,
		// drop any subsequent live events with seq <= snapshot.seq as dupes.
		if (eventName === 'stream_snapshot') {
			const snapshot = data as unknown as StreamSnapshotPayload;
			// Adopt the stream_id from the snapshot in case join() didn't
			// set it yet (the snapshot may arrive before joinChat resolves).
			if (snapshot.stream_id) {
				this.streamId = snapshot.stream_id;
			}
			this.hydrateFromSnapshot(snapshot);
			this.lastSeq = snapshot.seq;
			this.autoSnapshotApplied = true;
			// Adopt status from the snapshot. If the stream was already
			// terminal (done/error) when we joined, transition straight there —
			// settling any calls the snapshot still shows in flight.
			if (snapshot.status === 'done') {
				this._status = 'done';
				this.builder.settleDanglingToolCalls();
				this.notifyChange();
				this.terminalResolve?.();
			} else if (snapshot.status === 'error') {
				this._status = 'error';
				this.builder.settleDanglingToolCalls();
				this.notifyChange();
				this.terminalResolve?.();
			} else {
				this._status = 'streaming';
				this.notifyChange();
			}
			return;
		}

		// Filter events not belonging to our stream.
		const eventStreamId = data.stream_id as string | undefined;
		if (eventStreamId && this.streamId && eventStreamId !== this.streamId) {
			return;
		}

		if (this._status === 'resuming') {
			// While resuming, queue live events for reconciliation after snapshot.
			this.liveQueue.push({ event: eventName, data });
			return;
		}

		this.processEvent(eventName, data);
	}

	private processEvent(eventName: string, data: Record<string, unknown>): void {
		// Dedupe by seq.
		const seq = data.seq as number | undefined;
		if (seq != null && seq <= this.lastSeq) {
			return;
		}
		if (seq != null) {
			this.lastSeq = seq;
		}

		// Build the RuntimeStreamEvent for the builder.
		const runtimeEvent = { type: eventName, ...data } as RuntimeStreamEvent;

		// Terminal events. A turn can end (done, error, user cancel surfacing as
		// done) with tool calls still `started`/`running`; nothing will ever
		// finish them, so settle them before publishing the final messages.
		if (eventName === 'done') {
			this._status = 'done';
			this.builder.applyEvent(runtimeEvent);
			this.builder.settleDanglingToolCalls();
			this.notifyChange(runtimeEvent);
			this.terminalResolve?.();
			return;
		}

		if (eventName === 'error') {
			this._status = 'error';
			this.builder.applyEvent(runtimeEvent);
			this.builder.settleDanglingToolCalls();
			this.notifyChange(runtimeEvent);
			this.terminalResolve?.();
			return;
		}

		// Normal stream events.
		if (this._status !== 'streaming') {
			this._status = 'streaming';
		}
		this.builder.applyEvent(runtimeEvent);
		this.notifyChange(runtimeEvent);
	}

	private notifyChange(event?: RuntimeStreamEvent): void {
		this.onChange?.(this.builder.getMessages(), event);
	}

	// -----------------------------------------------------------------
	// Snapshot hydration
	// -----------------------------------------------------------------

	private hydrateFromSnapshot(snapshot: StreamSnapshotPayload): void {
		this.builder.hydrateFromSnapshot(snapshot);
	}
}
