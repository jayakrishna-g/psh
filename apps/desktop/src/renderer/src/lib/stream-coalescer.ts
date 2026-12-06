/**
 * Per-chat RAF coalescer for streaming state updates.
 *
 * The `ChatStreamManager` from `cairnly-runtime-bindings/stream-manager` is intentionally
 * synchronous: it fires `onStateChange` once per Socket.IO event (i.e. once
 * per token during a stream). At 20–50 events/sec that translates to 20–50
 * Zustand `set()` calls/sec in the renderer, which dominates main-thread
 * cost on large streams.
 *
 * This coalescer sits at the renderer boundary, buffers the latest
 * `ChatStreamState` per `chatId`, and flushes it. Two tiers:
 *
 *   - **Foreground** — chats visible in a pane (`isForeground` returns true).
 *     Flushed once per `requestAnimationFrame` (~60Hz). The user sees these
 *     in real time; cap at the display refresh rate.
 *
 *   - **Background** — chats streaming with no open pane (sidebar dot only).
 *     Flushed on a longer interval (default 250ms / ~4Hz). The user can't
 *     see the per-token motion; coarse updates are enough for the dot.
 *
 * UX-critical transitions force a synchronous flush in both tiers so the
 * user never waits a frame (or 250ms) for them:
 *   - status `idle → submitted` (composer "Working..." indicator)
 *   - first renderable assistant content (actual perceived TTFT)
 *   - a new pre-content runtime progress message
 *   - status `→ done` / `→ error` (terminal states)
 *   - `streamingMessageId` changes (new turn, or pendingId → realId swap)
 *   - `pendingDeferred` changes (any input request must appear now)
 *
 * Per-chat clears (`state === EMPTY_STREAM_STATE`, emitted by the manager's
 * `clearChat` / `disconnect`) and global clears (`onClearAll`) drop any
 * pending buffered snapshot for the affected chat(s) before applying — a
 * stale flush after clear would resurrect the cleared chat.
 *
 * A hidden page has no animation frames, so a visible chat would stop
 * updating the moment the window went behind another app and come back
 * seconds stale, catching up in one burst. While the page is hidden every
 * chat takes the background tier (its timer still runs, if slowed), and the
 * moment it shows again everything buffered is applied before its first frame.
 *
 * Promotion: when a previously-background chat enters foreground (user
 * focuses a pane that was streaming in the background), its buffered
 * snapshot is drained into the foreground flush path immediately so the
 * user never sees stale content on the chat they just switched to.
 *
 * The class is dependency-injection friendly so tests can pass fake
 * `requestAnimationFrame` / `setTimeout` implementations and advance time
 * manually.
 */

import {
	EMPTY_STREAM_STATE,
	type ChatStatus,
	type ChatStreamState,
} from 'cairnly-runtime-bindings/stream-manager';

type FlushedSignature = {
	status: ChatStatus;
	streamingMessageId: string | null;
	streamingHasVisibleContent: boolean;
	liveProgressMessage: string | null;
	pendingKind: NonNullable<ChatStreamState['pendingDeferred']>['kind'] | null;
	pendingRequestId: string | null;
	pendingDeferred: ChatStreamState['pendingDeferred'];
};

export type StreamCoalescerOptions = {
	/** Called once per flushed (chatId, state) pair on the main thread. */
	apply: (chatId: string, state: ChatStreamState) => void;
	/**
	 * Tier predicate. Returns `true` when the chat is currently visible in
	 * any pane and should flush at RAF (~60Hz). Returns `false` for
	 * background-streaming chats (~4Hz). Default: all chats treated as
	 * foreground (preserves single-tier baseline behavior).
	 */
	isForeground?: (chatId: string) => boolean;
	/** Override for tests. Defaults to `requestAnimationFrame`. */
	raf?: (cb: () => void) => number;
	/** Override for tests. Defaults to `cancelAnimationFrame`. */
	cancelRaf?: (id: number) => void;
	/** Override for tests. Defaults to `setTimeout`. */
	setTimeoutFn?: (cb: () => void, ms: number) => number;
	/** Override for tests. Defaults to `clearTimeout`. */
	clearTimeoutFn?: (id: number) => void;
	/** Background flush interval in ms. Default: 250. */
	backgroundFlushIntervalMs?: number;
	/** Whether the page is hidden. Defaults to `document.visibilityState`. */
	isPageHidden?: () => boolean;
};

export class StreamCoalescer {
	private readonly apply: (chatId: string, state: ChatStreamState) => void;
	private readonly isForeground: (chatId: string) => boolean;
	private readonly raf: (cb: () => void) => number;
	private readonly cancelRaf: (id: number) => void;
	private readonly setTimeoutFn: (cb: () => void, ms: number) => number;
	private readonly clearTimeoutFn: (id: number) => void;
	private readonly backgroundFlushIntervalMs: number;
	private readonly isPageHidden: () => boolean;

	// Foreground buffer: chats visible in a pane.
	private fgBuffer = new Map<string, ChatStreamState>();
	// Background buffer: chats streaming with no open pane.
	private bgBuffer = new Map<string, ChatStreamState>();
	// Last-applied UX-critical signature per chat. Updated only on actual apply.
	private lastFlushed = new Map<string, FlushedSignature>();

	private rafId: number | null = null;
	private bgTimerId: number | null = null;

	constructor(options: StreamCoalescerOptions) {
		this.apply = options.apply;
		this.isForeground = options.isForeground ?? (() => true);
		this.raf = options.raf ?? ((cb) => requestAnimationFrame(cb));
		this.cancelRaf = options.cancelRaf ?? ((id) => cancelAnimationFrame(id));
		this.setTimeoutFn = options.setTimeoutFn ?? ((cb, ms) => window.setTimeout(cb, ms));
		this.clearTimeoutFn = options.clearTimeoutFn ?? ((id) => window.clearTimeout(id));
		this.backgroundFlushIntervalMs = options.backgroundFlushIntervalMs ?? 250;
		this.isPageHidden = options.isPageHidden
			?? (() => typeof document !== 'undefined' && document.visibilityState === 'hidden');
	}

	/**
	 * Wire this to the document's `visibilitychange`. Hiding moves what waits
	 * for a frame onto the timer, since no frame will come; showing applies
	 * everything buffered at once, so the first frame back is current.
	 */
	onVisibilityChange(): void {
		if (this.isPageHidden()) {
			if (this.rafId != null) {
				this.cancelRaf(this.rafId);
				this.rafId = null;
			}
			for (const [chatId, state] of this.fgBuffer) this.bgBuffer.set(chatId, state);
			this.fgBuffer.clear();
			if (this.bgBuffer.size > 0 && this.bgTimerId == null) {
				this.bgTimerId = this.setTimeoutFn(() => this.flushBg(), this.backgroundFlushIntervalMs);
			}
			return;
		}
		if (this.bgTimerId != null) {
			this.clearTimeoutFn(this.bgTimerId);
			this.bgTimerId = null;
		}
		this.flushBg();
		this.flushNow();
	}

	/**
	 * Wire this directly to `ChatStreamManager`'s `onStateChange` callback.
	 * Handles the `EMPTY_STREAM_STATE` clear signal inline so the caller
	 * doesn't need a second hook.
	 *
	 * `applyClear` is what should be called when the manager emits a clear
	 * for `chatId` — typically `useChatStreamStore.getState().clearChat`.
	 */
	receive(
		chatId: string,
		state: ChatStreamState,
		applyClear: (chatId: string) => void,
	): void {
		if (state === EMPTY_STREAM_STATE) {
			// Drop any pending snapshot for this chat before clearing, or a
			// late flush would resurrect it.
			this.drop(chatId);
			applyClear(chatId);
			return;
		}
		this.schedule(chatId, state);
	}

	/**
	 * Wire this to `ChatStreamManager`'s `onClearAll` callback.
	 */
	receiveClearAll(applyClearAll: () => void): void {
		this.dropAll();
		applyClearAll();
	}

	/**
	 * Move a chat's pending background snapshot (if any) into the foreground
	 * flush path so the user sees the latest content within one frame
	 * after focusing the chat. Idempotent and cheap when there's nothing
	 * buffered.
	 */
	promoteForeground(chatId: string): void {
		const pending = this.bgBuffer.get(chatId);
		// A hidden page stays on the timer; showing it flushes everything.
		if (pending === undefined || this.isPageHidden()) return;
		this.bgBuffer.delete(chatId);
		this.fgBuffer.set(chatId, pending);
		if (this.rafId == null) {
			this.rafId = this.raf(() => this.flushFg());
		}
	}

	/** Drop any pending buffered snapshot for `chatId`. */
	drop(chatId: string): void {
		this.fgBuffer.delete(chatId);
		this.bgBuffer.delete(chatId);
		this.lastFlushed.delete(chatId);
	}

	/** Drop all pending buffered snapshots and cancel pending timers. */
	dropAll(): void {
		this.fgBuffer.clear();
		this.bgBuffer.clear();
		this.lastFlushed.clear();
		if (this.rafId != null) {
			this.cancelRaf(this.rafId);
			this.rafId = null;
		}
		if (this.bgTimerId != null) {
			this.clearTimeoutFn(this.bgTimerId);
			this.bgTimerId = null;
		}
	}

	/**
	 * Test-only: synchronously drain the pending foreground flush.
	 * Production callers should let the RAF do its job.
	 */
	flushNow(): void {
		if (this.rafId != null) {
			this.cancelRaf(this.rafId);
			this.rafId = null;
		}
		this.flushFg();
	}

	/**
	 * Test-only: synchronously drain the pending background flush.
	 */
	flushBgNow(): void {
		if (this.bgTimerId != null) {
			this.clearTimeoutFn(this.bgTimerId);
			this.bgTimerId = null;
		}
		this.flushBg();
	}

	private schedule(chatId: string, state: ChatStreamState): void {
		const force = this.shouldForceFlush(chatId, state);
		// Tier selection is recomputed on every event — a chat may move
		// between fg/bg during its lifetime (pane closed/opened).
		const fg = this.isForeground(chatId) && !this.isPageHidden();

		// Force-flush bypasses both tiers. Drop any stale buffer entry first
		// so the latest snapshot is the only thing that gets applied.
		if (force) {
			this.fgBuffer.delete(chatId);
			this.bgBuffer.delete(chatId);
			this.fgBuffer.set(chatId, state);
			this.flushNow();
			return;
		}

		// Whenever the tier flips, scrub the other tier's buffer for this
		// chat so we don't double-apply or apply out of order.
		if (fg) {
			this.bgBuffer.delete(chatId);
			this.fgBuffer.set(chatId, state);
			if (this.rafId == null) {
				this.rafId = this.raf(() => this.flushFg());
			}
		} else {
			this.fgBuffer.delete(chatId);
			this.bgBuffer.set(chatId, state);
			if (this.bgTimerId == null) {
				this.bgTimerId = this.setTimeoutFn(
					() => this.flushBg(),
					this.backgroundFlushIntervalMs,
				);
			}
		}
	}

	private flushFg(): void {
		this.rafId = null;
		if (this.fgBuffer.size === 0) return;
		const snap = new Map(this.fgBuffer);
		this.fgBuffer.clear();
		for (const [chatId, state] of snap) {
			this.apply(chatId, state);
			this.lastFlushed.set(chatId, signatureOf(state));
		}
	}

	private flushBg(): void {
		this.bgTimerId = null;
		if (this.bgBuffer.size === 0) return;
		const snap = new Map(this.bgBuffer);
		this.bgBuffer.clear();
		for (const [chatId, state] of snap) {
			this.apply(chatId, state);
			this.lastFlushed.set(chatId, signatureOf(state));
		}
	}

	private shouldForceFlush(chatId: string, state: ChatStreamState): boolean {
		const prev = this.lastFlushed.get(chatId);
		// First event for this chat — apply right away so the very first
		// paint is never delayed.
		if (!prev) return true;
		const next = signatureOf(state);
		if (next.streamingMessageId !== prev.streamingMessageId) return true;
		// `prompt_committed` normally changes submitted → streaming before any
		// provider output. Key off the first renderable assistant payload instead
		// of that acknowledgement so the actual first token/tool/reasoning event
		// cannot sit behind an already-scheduled RAF.
		if (!prev.streamingHasVisibleContent && next.streamingHasVisibleContent) return true;
		if (
			next.liveProgressMessage !== null
			&& next.liveProgressMessage !== prev.liveProgressMessage
		) return true;
		if (next.pendingKind !== prev.pendingKind) return true;
		if (next.pendingRequestId !== prev.pendingRequestId) return true;
		if (
			next.pendingDeferred !== prev.pendingDeferred
			&& next.pendingRequestId === null
		) return true;
		if (next.status !== prev.status) {
			// Only forward transitions to UX-critical statuses need a frame
			// skip; pure streaming churn (`streaming → streaming`) does not.
			if (
				next.status === 'submitted' ||
				next.status === 'done' ||
				next.status === 'error'
			) {
				return true;
			}
		}
		return false;
	}
}

function streamingHasVisibleContent(state: ChatStreamState): boolean {
	if (!state.streamingMessageId) return false;
	const message = state.messages.find((item) => item.id === state.streamingMessageId);
	if (!message) return false;
	if (message.content.trim().length > 0) return true;
	return message.contentParts.some((part) => {
		if (part.type === 'text' || part.type === 'reasoning') {
			return part.content.trim().length > 0;
		}
		return true;
	});
}

function signatureOf(state: ChatStreamState): FlushedSignature {
	const pending = state.pendingDeferred;
	const hasVisibleContent = streamingHasVisibleContent(state);
	return {
		status: state.status,
		streamingMessageId: state.streamingMessageId,
		streamingHasVisibleContent: hasVisibleContent,
		liveProgressMessage: hasVisibleContent ? null : state.runtimeStatusMessage,
		pendingKind: pending?.kind ?? null,
		pendingRequestId: pending?.request_id ?? pending?.tool_calls?.[0]?.tool_call_id ?? null,
		pendingDeferred: pending,
	};
}
