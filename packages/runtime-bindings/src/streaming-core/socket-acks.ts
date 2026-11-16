/**
 * Acknowledged-emit helpers used by ChatSocket (`streaming-core/socket.ts`).
 *
 * Both helpers build on `socket.timeout(ms).emit(...)`: socket.io-client
 * registers those acks "with error", so a disconnect rejects them immediately
 * ("socket has been disconnected") instead of silently deleting the callback —
 * the failure mode that used to leave hand-rolled 30s timers to fire for
 * operations the server had already processed.
 */

export const ACK_TIMEOUT_MS = 30_000;

/**
 * The slice of a socket.io `Socket` these helpers need. Deliberately loose on
 * `emit` so sockets typed with concrete event maps are assignable.
 */
export type TimeoutAckSocket = {
	connected: boolean;
	timeout(ms: number): { emit(...args: any[]): unknown };
};

/** socket.io-client invokes timeout-acks with exactly this error on disconnect. */
export function isDisconnectAckError(err: Error): boolean {
	return err.message === 'socket has been disconnected';
}

/**
 * Emit `event` and resolve with its acknowledgement, or reject with a
 * `label`-prefixed error on timeout or mid-flight disconnect. Resolves
 * `undefined` when the server acks with no payload — callers supply their own
 * fallback so ack-shape defaults stay next to the event they belong to.
 */
export function emitAcked<Ack>(
	socket: TimeoutAckSocket,
	event: string,
	payload: Record<string, unknown>,
	label: string,
	timeoutMs = ACK_TIMEOUT_MS,
): Promise<Ack | undefined> {
	if (!socket.connected) {
		return Promise.reject(new Error('Socket is not connected'));
	}
	return new Promise<Ack | undefined>((resolve, reject) => {
		socket.timeout(timeoutMs).emit(event, payload, (err: Error | null, ack?: Ack) => {
			if (err) {
				reject(
					new Error(
						isDisconnectAckError(err)
							? `${label} failed: socket disconnected before acknowledgement`
							: `${label} timed out`,
					),
				);
				return;
			}
			resolve(ack);
		});
	});
}

type AckCallback<Ack> = (err: Error | null, ack?: Ack) => void;

type PendingJoin<Ack> = {
	promise: Promise<Ack>;
	resolve: (ack: Ack) => void;
	reject: (error: Error) => void;
	/** True while a join_chat emission for this pending is on the wire. */
	inFlight: boolean;
	/** Whether this join already replaced one connected-but-unresponsive transport. */
	timeoutRecoveryAttempted: boolean;
};

export type JoinCoordinatorOptions<Ack> = {
	/** Emit one join attempt via `socket.timeout(...).emit('join_chat', ...)`. */
	emitJoin: (chatId: string, callback: AckCallback<Ack>) => void;
	isConnected: () => boolean;
	/** Whether the room is still wanted — drives re-attempts after reconnect. */
	isDesired: (chatId: string) => boolean;
	/** Replace or reconnect the transport when a desired join cannot be acknowledged. */
	requestReconnect?: () => void;
	/** Ack to resolve with when the server acks without a payload. */
	fallbackAck: () => Ack;
};

/**
 * Deduplicates concurrent join requests per chat and carries an unanswered
 * join across a reconnect: a join belongs to the desired room, not to one
 * transient connection.
 *
 * Results are intentionally NOT cached — a `JoinChatAck` carries live state
 * (`active_stream_id`, `queued_prompts`, `snapshot`) and the server re-sends a
 * fresh `stream_snapshot` on every real join, so once a join settles the next
 * request must reach the server again. Only in-flight requests are shared.
 *
 * Every emission gets its own full ack timeout (via `socket.timeout()`). When
 * an attempt loses its connection, the desired join remains pending until
 * `handleConnect` can re-emit it or chat/socket lifecycle explicitly cancels
 * it. A connected-but-unacknowledged join may replace one half-open transport;
 * a second timeout on the replacement fails instead of resetting every room
 * forever.
 */
export class JoinCoordinator<Ack> {
	private pending = new Map<string, PendingJoin<Ack>>();

	constructor(private readonly options: JoinCoordinatorOptions<Ack>) {}

	/** Join `chatId`, sharing any in-flight request for the same chat. */
	request(chatId: string): Promise<Ack> {
		const existing = this.pending.get(chatId);
		if (existing) {
			if (!existing.inFlight) {
				if (this.options.isConnected()) this.attempt(chatId, existing);
				else this.options.requestReconnect?.();
			}
			return existing.promise;
		}
		if (!this.options.isConnected()) {
			if (!this.options.isDesired(chatId) || !this.options.requestReconnect) {
				return Promise.reject(new Error('Socket is not connected'));
			}
			const pending = this.createPending();
			this.pending.set(chatId, pending);
			// Close the pre-emission disconnect race: desired joins wait for the
			// transport instead of leaking "Socket is not connected" to the caller.
			this.options.requestReconnect();
			return pending.promise;
		}
		const pending = this.createPending();
		this.pending.set(chatId, pending);
		this.attempt(chatId, pending);
		return pending.promise;
	}

	/**
	 * On a fresh connection: re-emit surviving pendings, then re-enter every
	 * desired room so server-side room membership is restored. Background
	 * rejoins are fire-and-forget; their rejections must not go unhandled.
	 */
	handleConnect(desiredRooms: Iterable<string>): void {
		for (const [chatId, pending] of this.pending) {
			if (!pending.inFlight) this.attempt(chatId, pending);
		}
		for (const chatId of desiredRooms) {
			if (this.pending.has(chatId)) continue;
			this.request(chatId).catch(() => {});
		}
	}

	/**
	 * Stop tracking `chatId` and reject its pending join. A late acknowledgement
	 * may still invoke the attempt callback, but resolving an already-rejected
	 * promise is a no-op and must not revive a room the caller has left.
	 */
	leave(chatId: string, reason: string): void {
		const pending = this.pending.get(chatId);
		if (!pending) return;
		this.pending.delete(chatId);
		pending.reject(new Error(reason));
	}

	/** Reject everything (socket is closing). Safe against late ack callbacks. */
	closeAll(reason: string): void {
		for (const pending of this.pending.values()) {
			pending.reject(new Error(reason));
		}
		this.pending.clear();
	}

	private attempt(chatId: string, pending: PendingJoin<Ack>): void {
		pending.inFlight = true;
		this.options.emitJoin(chatId, (err, ack) => {
			pending.inFlight = false;
			const current = this.pending.get(chatId) === pending;
			if (!err) {
				if (current) this.pending.delete(chatId);
				pending.resolve(ack ?? this.options.fallbackAck());
				return;
			}
			const disconnected = isDisconnectAckError(err) || !this.options.isConnected();
			if (current && this.options.isDesired(chatId)) {
				if (disconnected && this.options.requestReconnect) {
					// A genuinely disconnected transport uses Socket.IO's normal backoff and
					// may wait indefinitely for the VPN/network to return.
					this.options.requestReconnect();
					return;
				}
				if (
					!disconnected &&
					!pending.timeoutRecoveryAttempted &&
					this.options.requestReconnect
				) {
					// Timeout-callback errors are transport-level; application join errors
					// arrive in the acknowledgement payload. Every join currently using this
					// transport shares its one recovery budget: otherwise persistently hung
					// rooms can take turns resetting the replacement connection forever.
					for (const affected of this.pending.values()) {
						affected.timeoutRecoveryAttempted = true;
					}
					this.options.requestReconnect();
					return;
				}
				if (!disconnected && pending.timeoutRecoveryAttempted) {
					this.pending.delete(chatId);
					pending.reject(
						new Error('joinChat failed: runtime did not acknowledge after reconnect'),
					);
					return;
				}
			}
			if (current) this.pending.delete(chatId);
			pending.reject(
				new Error(disconnected ? 'joinChat failed: socket disconnected' : 'joinChat timed out'),
			);
		});
	}

	private createPending(): PendingJoin<Ack> {
		let resolve!: (ack: Ack) => void;
		let reject!: (error: Error) => void;
		const promise = new Promise<Ack>((resolvePromise, rejectPromise) => {
			resolve = resolvePromise;
			reject = rejectPromise;
		});
		return { promise, resolve, reject, inFlight: false, timeoutRecoveryAttempted: false };
	}
}
