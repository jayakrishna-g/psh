import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';

import type { Socket } from 'socket.io-client';

import { ACK_TIMEOUT_MS } from '../../src/streaming-core/socket-acks.js';
import { ChatSocket, type ClientEvents, type ServerEvents } from '../../src/streaming-core/socket.js';
import type { JoinChatAck } from '../../src/core/types.js';

type Emission = {
	event: string;
	data: Record<string, unknown>;
	ack: ((err: Error | null, ack?: unknown) => void) | null;
	settled: boolean;
};

/**
 * Stand-in for a socket.io Socket, injected through the `socketFactory` test
 * seam so tests exercise the real ChatSocket constructor and wiring. Mirrors
 * the library behavior the join logic depends on: timeout-acks are invoked
 * with `new Error('socket has been disconnected')` when the connection drops.
 */
class FakeSocket {
	connected = false;
	// Start like autoConnect:false; connect() activates the library retry loop.
	active = false;
	connectCalls = 0;
	transportCloseCalls = 0;
	auth: Record<string, string> = {};
	io = Object.assign(new EventEmitter(), {
		engine: {
			close: () => {
				this.transportCloseCalls += 1;
				this.simulateDisconnect('transport close');
			},
		},
	});
	emissions: Emission[] = [];
	private handlers = new Map<string, Set<(...args: unknown[]) => void>>();

	on(event: string, fn: (...args: unknown[]) => void): this {
		let set = this.handlers.get(event);
		if (!set) {
			set = new Set();
			this.handlers.set(event, set);
		}
		set.add(fn);
		return this;
	}

	once(event: string, fn: (...args: unknown[]) => void): this {
		const wrapper = (...args: unknown[]) => {
			this.off(event, wrapper);
			fn(...args);
		};
		return this.on(event, wrapper);
	}

	off(event: string, fn: (...args: unknown[]) => void): this {
		this.handlers.get(event)?.delete(fn);
		return this;
	}

	emit(event: string, data: Record<string, unknown>): this {
		this.emissions.push({ event, data, ack: null, settled: true });
		return this;
	}

	timeout(_ms: number) {
		return {
			emit: (event: string, data: Record<string, unknown>, ack: (err: Error | null, ack?: unknown) => void) => {
				const emission: Emission = {
					event,
					data,
					settled: false,
					ack: (err, ackPayload) => {
						emission.settled = true;
						ack(err, ackPayload);
					},
				};
				this.emissions.push(emission);
			},
		};
	}

	disconnect(): void {
		this.active = false;
		this.simulateDisconnect('io client disconnect');
	}

	connect(): void {
		this.connectCalls += 1;
		this.active = true;
	}

	simulateConnect(): void {
		this.active = true;
		this.connected = true;
		this.fire('connect');
	}

	simulateDisconnect(reason = 'transport close'): void {
		this.connected = false;
		// Match socket.io-client: notify disconnect before clearing ACKs so
		// terminal handlers can reject desired joins before ACK cleanup runs.
		this.fire('disconnect', reason);
		for (const emission of this.emissions) {
			if (!emission.settled && emission.ack) emission.ack(new Error('socket has been disconnected'));
		}
	}

	simulateConnectError(error: Error): void {
		this.fire('connect_error', error);
	}

	simulateServerEvent(event: string, payload: Record<string, unknown>): void {
		this.fire(event, payload);
	}

	private fire(event: string, ...args: unknown[]): void {
		for (const fn of [...(this.handlers.get(event) ?? [])]) fn(...args);
	}
}

function harness() {
	const fake = new FakeSocket();
	const client = new ChatSocket({
		url: 'http://runtime.test',
		socketFactory: () => fake as unknown as Socket<ServerEvents, ClientEvents>,
	});
	const joins = () => fake.emissions.filter((emission) => emission.event === 'join_chat');
	return { fake, client, joins };
}

test('server disconnect rejects pending joins but preserves desired rooms for explicit recovery', async () => {
	const fake = new FakeSocket();
	const errors: Array<Error & { terminal?: boolean }> = [];
	const client = new ChatSocket({
		url: 'http://runtime.test',
		socketFactory: () => fake as unknown as Socket<ServerEvents, ClientEvents>,
		onError: (error) => errors.push(error),
	});
	fake.simulateConnect();
	const rejected = assert.rejects(client.joinChat('server-closed'), /Runtime disconnected this session/);
	fake.active = false;
	fake.simulateDisconnect('io server disconnect');
	await rejected;
	assert.equal(errors.length, 1);
	assert.equal(errors[0]!.terminal, true);
	assert.equal(fake.connectCalls, 0, 'do not blindly retry a server-initiated disconnect');

	client.reconnect();
	fake.simulateConnect();
	const recovered = client.joinChat('server-closed');
	fake.emissions.filter((emission) => emission.event === 'join_chat').at(-1)!.ack!(null, { status: 'joined' });
	assert.deepEqual(await recovered, { status: 'joined' });
	fake.simulateDisconnect('transport close');
	assert.equal(errors.length, 1, 'transient transport loss belongs to native retries');
	client.close();
	assert.equal(errors.length, 1, 'intentional client close is not a terminal error');
});

test('reconnect waits for the active Socket.IO handshake and refreshes auth without sending another CONNECT', () => {
	const fake = new FakeSocket();
	const client = new ChatSocket({
		url: 'http://runtime.test',
		socketFactory: () => fake as unknown as Socket<ServerEvents, ClientEvents>,
	});
	client.reconnect({ token: 'first' });
	assert.equal(fake.connectCalls, 1);
	assert.equal(fake.active, true);
	client.reconnect({ token: 'fresh' });
	client.reconnect({ token: 'fresh' });
	assert.equal(fake.auth.token, 'fresh');
	assert.equal(fake.connectCalls, 1, 'active includes a namespace handshake that has not connected yet');
	const join = client.joinChat('during-handshake');
	void join.catch(() => {});
	assert.equal(fake.connectCalls, 1, 'joining must also wait for the existing handshake');
	client.close();
});

test('stream recovery is notified only after the namespace reconnect has completed', () => {
	const fake = new FakeSocket();
	const recovered: number[] = [];
	const client = new ChatSocket({
		url: 'http://runtime.test',
		socketFactory: () => fake as unknown as Socket<ServerEvents, ClientEvents>,
		onReconnect: (attempt) => {
			assert.equal(client.connected, true);
			recovered.push(attempt);
		},
	});
	fake.simulateConnect();
	assert.deepEqual(recovered, [], 'initial connection is not a reconnect');
	fake.simulateDisconnect();
	fake.io.emit('reconnect', 3);
	assert.deepEqual(recovered, [], 'Manager reconnect is only transport readiness');
	fake.simulateConnect();
	assert.deepEqual(recovered, [3]);
	fake.disconnect();
	client.reconnect();
	fake.simulateConnect();
	assert.deepEqual(recovered, [3, 0], 'explicit namespace reconnection also restores streams');
	fake.simulateDisconnect();
	fake.io.emit('reconnect', 7);
	fake.active = false;
	fake.simulateConnectError(new Error('authentication rejected'));
	client.reconnect();
	fake.simulateConnect();
	assert.deepEqual(recovered, [3, 0, 0], 'a rejected handshake must not leak its old retry attempt');
	client.close();
});

test('a terminal post-connect error cannot leave a dead socket falsely connected', async () => {
	const fake = new FakeSocket();
	const client = new ChatSocket({
		url: 'http://runtime.test',
		socketFactory: () => fake as unknown as Socket<ServerEvents, ClientEvents>,
	});
	fake.simulateConnect();
	const join = client.joinChat('protocol-recovery');
	const rejected = assert.rejects(join, /protocol rejection/);
	// socket.io-client destroys Manager subscriptions on CONNECT_ERROR but
	// does not clear connected if a CONNECT packet was accepted first.
	fake.active = false;
	fake.simulateConnectError(new Error('protocol rejection'));
	await rejected;
	assert.equal(client.connected, false);
	assert.equal(fake.connectCalls, 0, 'terminal errors must not retry automatically');
	client.reconnect({ token: 'refreshed' });
	assert.equal(fake.connectCalls, 1);
	fake.simulateConnect();
	const retried = client.joinChat('protocol-recovery');
	fake.emissions.filter((emission) => emission.event === 'join_chat').at(-1)!.ack!(null, { status: 'joined' });
	assert.deepEqual(await retried, { status: 'joined' });
	client.close();
});

test('a pending join survives reconnect and is shared with the explicit rejoin', async () => {
	const { fake, client, joins } = harness();
	fake.simulateConnect();

	const originalJoin = client.joinChat('chat-reconnect');
	assert.equal(joins().length, 1);

	fake.simulateDisconnect();
	fake.simulateConnect();
	assert.equal(joins().length, 2, 'reconnect must re-emit the pending join');

	const explicitRejoin = client.joinChat('chat-reconnect');
	assert.strictEqual(explicitRejoin, originalJoin);
	assert.equal(joins().length, 2, 'reconnect and explicit join must share one emission');

	const currentAck: JoinChatAck = { status: 'joined', active_stream_id: 'current-stream' };
	joins()[1].ack!(null, currentAck);
	assert.deepEqual(await originalJoin, currentAck);
	assert.deepEqual(await explicitRejoin, currentAck);
});

test('joinChat started while disconnected reconnects and joins on the next connection', async () => {
	const { fake, client, joins } = harness();
	const join = client.joinChat('chat-offline-race');
	join.catch(() => {});

	assert.equal(fake.connectCalls, 1);
	assert.equal(joins().length, 0);

	fake.simulateConnect();
	assert.equal(joins().length, 1);
	joins()[0].ack!(null, { status: 'joined', active_stream_id: 'stream-recovered' });
	assert.deepEqual(await join, { status: 'joined', active_stream_id: 'stream-recovered' });
});

test('multiple joins started offline share one reconnect and all join', async () => {
	const { fake, client, joins } = harness();
	const first = client.joinChat('chat-offline-a');
	const second = client.joinChat('chat-offline-b');
	first.catch(() => {});
	second.catch(() => {});

	assert.equal(fake.connectCalls, 1, 'offline rooms must share one connection attempt');
	assert.equal(joins().length, 0);
	fake.simulateConnect();
	assert.equal(joins().length, 2);
	joins()[0].ack!(null, { status: 'joined', active_stream_id: 'stream-a' });
	joins()[1].ack!(null, { status: 'joined', active_stream_id: 'stream-b' });
	assert.deepEqual(await first, { status: 'joined', active_stream_id: 'stream-a' });
	assert.deepEqual(await second, { status: 'joined', active_stream_id: 'stream-b' });
});

test('a desired join remains pending through a slow reconnect', async (t) => {
	t.mock.timers.enable({ apis: ['setTimeout'] });
	const { fake, client, joins } = harness();
	fake.simulateConnect();

	const originalJoin = client.joinChat('chat-slow-reconnect');
	let settled = false;
	void originalJoin.then(
		() => { settled = true; },
		() => { settled = true; },
	);
	fake.simulateDisconnect();
	t.mock.timers.tick(ACK_TIMEOUT_MS * 4);
	await Promise.resolve();
	assert.equal(settled, false, 'offline time alone must not fail a desired join');

	fake.simulateConnect();
	assert.equal(joins().length, 2, 'connect must retry the original desired join');

	const explicitRejoin = client.joinChat('chat-slow-reconnect');
	assert.strictEqual(explicitRejoin, originalJoin);
	assert.equal(joins().length, 2, 'explicit join must share the surviving join');
	joins()[1].ack!(null, { status: 'joined', active_stream_id: 'fresh-stream' });
	assert.deepEqual(await originalJoin, {
		status: 'joined',
		active_stream_id: 'fresh-stream',
	});
	assert.deepEqual(await explicitRejoin, {
		status: 'joined',
		active_stream_id: 'fresh-stream',
	});
});

test('background-task stop resolves the runtime acknowledgement', async () => {
	const { fake, client } = harness();
	fake.simulateConnect();

	const stopped = client.killBackgroundTask('chat-stop', 'shell-1');
	const emission = fake.emissions.find((candidate) => candidate.event === 'kill_background_task');
	assert.deepEqual(emission?.data, { chat_id: 'chat-stop', shell_id: 'shell-1' });
	emission?.ack?.(null, { status: 'ok', killed: false });
	assert.equal(await stopped, false);
});

test('a terminal connection error rejects a desired join waiting for reconnect', async () => {
	const { fake, client } = harness();
	fake.simulateConnect();

	const join = client.joinChat('chat-terminal-reconnect');
	fake.simulateDisconnect();
	fake.active = false;
	fake.simulateConnectError(new Error('authentication rejected'));

	await assert.rejects(join, /joinChat failed: authentication rejected/);
});

test('a retryable connection error keeps a desired join pending', async () => {
	const { fake, client, joins } = harness();
	fake.simulateConnect();

	const join = client.joinChat('chat-retryable-error');
	let settled = false;
	void join.then(
		() => { settled = true; },
		() => { settled = true; },
	);
	fake.simulateDisconnect();
	fake.simulateConnectError(new Error('temporary network failure'));
	await Promise.resolve();
	assert.equal(settled, false, 'a retryable connection error must not reject the join');

	fake.simulateConnect();
	joins()[1].ack!(null, { status: 'joined', active_stream_id: 'stream-recovered' });
	assert.deepEqual(await join, { status: 'joined', active_stream_id: 'stream-recovered' });
});

test('a settled join is not cached — the next joinChat asks the server again', async () => {
	const { fake, client, joins } = harness();
	fake.simulateConnect();

	const first = client.joinChat('chat-fresh');
	joins()[0].ack!(null, { status: 'joined', active_stream_id: null });
	await first;

	const second = client.joinChat('chat-fresh');
	assert.notStrictEqual(second, first);
	assert.equal(joins().length, 2, 'a re-join must fetch fresh state from the server');
	joins()[1].ack!(null, { status: 'joined', active_stream_id: 'live-stream' });
	assert.deepEqual(await second, { status: 'joined', active_stream_id: 'live-stream' });
});

test('an error ack is not sticky — the next joinChat retries against the server', async () => {
	const { fake, client, joins } = harness();
	fake.simulateConnect();

	const failed = client.joinChat('chat-err');
	joins()[0].ack!(null, { error: 'chat not ready' });
	await failed;
	assert.equal(fake.transportCloseCalls, 0, 'application acknowledgements must not reset transport');
	assert.equal(fake.connectCalls, 0, 'application acknowledgements must not reconnect');

	const retry = client.joinChat('chat-err');
	assert.equal(joins().length, 2, 'the retry must reach the server');
	joins()[1].ack!(null, { status: 'joined' });
	assert.deepEqual(await retry, { status: 'joined' });
});

test('an attempt timeout keeps a desired join pending until the chat leaves', async () => {
	const { fake, client, joins } = harness();
	fake.simulateConnect();

	const join = client.joinChat('chat-timeout');
	const rejection = assert.rejects(join, /Chat left before join completed/);
	joins()[0].ack!(new Error('operation has timed out'));
	assert.equal(fake.transportCloseCalls, 1);
	client.leaveChat('chat-timeout');
	await rejection;
});

test('VPN flapping during a streaming rejoin resets a half-open transport', async () => {
	const { fake, client, joins } = harness();
	fake.simulateConnect();

	const initialJoin = client.joinChat('chat-streaming');
	joins()[0].ack!(null, { status: 'joined', active_stream_id: 'stream-live' });
	await initialJoin;

	// First VPN drop is observed normally. The replacement connection starts
	// rejoining the active stream, then becomes half-open during the transition.
	fake.simulateDisconnect();
	fake.simulateConnect();
	const rejoin = client.joinChat('chat-streaming');
	assert.equal(joins().length, 2);
	let settled = false;
	void rejoin.then(
		() => { settled = true; },
		() => { settled = true; },
	);

	joins()[1].ack!(new Error('operation has timed out'));
	await Promise.resolve();

	assert.equal(fake.transportCloseCalls, 1, 'the half-open Engine.IO transport must close');
	assert.equal(settled, false, 'the streaming rejoin must wait for transport recovery');

	fake.simulateConnect();
	assert.equal(joins().length, 3, 'the desired stream room must rejoin after recovery');
	joins()[2].ack!(null, { status: 'joined', active_stream_id: 'stream-live' });
	assert.deepEqual(await rejoin, { status: 'joined', active_stream_id: 'stream-live' });
});

test('persistent join timeouts stop after one transport reset', async () => {
	const { fake, client, joins } = harness();
	fake.simulateConnect();

	const join = client.joinChat('chat-persistently-unacknowledged');
	const rejected = assert.rejects(
		join,
		/joinChat failed: runtime did not acknowledge after reconnect/,
	);
	joins()[0].ack!(new Error('operation has timed out'));
	assert.equal(fake.transportCloseCalls, 1);

	fake.simulateConnect();
	assert.equal(joins().length, 2);
	joins()[1].ack!(new Error('operation has timed out'));

	assert.equal(fake.transportCloseCalls, 1, 'a fresh transport timeout must not close it again');
	await rejected;
});

test('persistent multi-room timeouts share one transport reset', async () => {
	const { fake, client, joins } = harness();
	fake.simulateConnect();

	const first = client.joinChat('chat-persistently-unacknowledged-a');
	const second = client.joinChat('chat-persistently-unacknowledged-b');
	const rejected = Promise.all([
		assert.rejects(first, /runtime did not acknowledge after reconnect/),
		assert.rejects(second, /runtime did not acknowledge after reconnect/),
	]);
	joins()[0].ack!(new Error('operation has timed out'));
	assert.equal(fake.transportCloseCalls, 1);

	fake.simulateConnect();
	assert.equal(joins().length, 4);
	joins()[2].ack!(new Error('operation has timed out'));
	joins()[3].ack!(new Error('operation has timed out'));

	assert.equal(fake.transportCloseCalls, 1, 'rooms must not take turns resetting transport');
	await rejected;
});

test('generic ack timeouts after transport loss wait for the active reconnect and retry every join', async () => {
	const { fake, client, joins } = harness();
	fake.simulateConnect();

	const first = client.joinChat('chat-timeout-a');
	const second = client.joinChat('chat-timeout-b');
	first.catch(() => {});
	second.catch(() => {});
	assert.equal(joins().length, 2);

	// The installed app hit this shape: Socket.IO's ack callback reported a
	// generic timeout even though the underlying transport was already gone.
	fake.connected = false;
	joins()[0].ack!(new Error('operation has timed out'));
	joins()[1].ack!(new Error('operation has timed out'));

	assert.equal(fake.connectCalls, 0, 'concurrent failed joins must wait for Socket.IO\'s active reconnect');
	fake.simulateConnect();
	assert.equal(joins().length, 4, 'both desired joins must be retried after reconnect');

	joins()[2].ack!(null, { status: 'joined', active_stream_id: 'stream-a' });
	joins()[3].ack!(null, { status: 'joined', active_stream_id: 'stream-b' });
	assert.deepEqual(await first, { status: 'joined', active_stream_id: 'stream-a' });
	assert.deepEqual(await second, { status: 'joined', active_stream_id: 'stream-b' });
});

test('simultaneous half-open joins reset transport once and restore every desired room', async () => {
	const { fake, client, joins } = harness();
	fake.simulateConnect();

	const first = client.joinChat('chat-half-open-a');
	const second = client.joinChat('chat-half-open-b');
	first.catch(() => {});
	second.catch(() => {});
	joins()[0].ack!(new Error('operation has timed out'));

	assert.equal(fake.transportCloseCalls, 1, 'one stale transport needs exactly one reset');
	fake.simulateConnect();
	assert.equal(joins().length, 4, 'every desired room must retry on the fresh connection');
	joins()[2].ack!(null, { status: 'joined', active_stream_id: 'stream-a' });
	joins()[3].ack!(null, { status: 'joined', active_stream_id: 'stream-b' });
	assert.deepEqual(await first, { status: 'joined', active_stream_id: 'stream-a' });
	assert.deepEqual(await second, { status: 'joined', active_stream_id: 'stream-b' });
});

test('a successful reconnect allows a later independent recovery cycle', async () => {
	const { fake, client, joins } = harness();
	fake.simulateConnect();

	const first = client.joinChat('chat-cycle-one');
	joins()[0].ack!(new Error('operation has timed out'));
	assert.equal(fake.transportCloseCalls, 1);
	fake.simulateConnect();
	joins()[1].ack!(null, { status: 'joined' });
	await first;

	const second = client.joinChat('chat-cycle-two');
	joins()[2].ack!(new Error('operation has timed out'));
	assert.equal(fake.transportCloseCalls, 2, 'connect must clear the one-recovery latch');
	fake.simulateConnect();
	joins()[3].ack!(null, { status: 'joined' });
	await second;
});

test('leaveChat fails a join that is waiting for a reconnect', async () => {
	const { fake, client, joins } = harness();
	fake.simulateConnect();

	const join = client.joinChat('chat-left');
	assert.equal(joins().length, 1);
	fake.simulateDisconnect();
	client.leaveChat('chat-left');
	await assert.rejects(join, /Chat left before join completed/);
});

test('leaveChat rejects an in-flight join and ignores its late ack', async () => {
	const { fake, client, joins } = harness();
	fake.simulateConnect();

	const join = client.joinChat('chat-race');
	const rejected = assert.rejects(join, /Chat left before join completed/);
	client.leaveChat('chat-race');
	joins()[0].ack!(null, { status: 'joined' });
	await rejected;
});

test('close() rejects pending joins', async () => {
	const { fake, client } = harness();
	fake.simulateConnect();

	const join = client.joinChat('chat-close');
	const rejection = assert.rejects(join, /Socket closed before join completed/);
	client.close();
	await rejection;
});

test('close() cancels a desired join before its first connection', async () => {
	const { fake, client, joins } = harness();
	const join = client.joinChat('chat-close-offline');
	const rejection = assert.rejects(join, /Socket closed before join completed/);

	client.close();
	await rejection;
	fake.simulateConnect();
	assert.equal(joins().length, 0, 'closed rooms must not join on a late connection');
});

test('sendPrompt rejects promptly when the connection dies mid-flight', async () => {
	const { fake, client } = harness();
	fake.simulateConnect();

	const send = client.sendPrompt('chat-prompt', 'hello');
	const rejection = assert.rejects(send, /sendPrompt failed: socket disconnected/);
	fake.simulateDisconnect();
	await rejection;
});

	test('snapshots subscribers before dispatching a server event', () => {
		const fake = new FakeSocket();
		const client = new ChatSocket({
			url: 'http://runtime.test',
			socketFactory: () => fake as unknown as Socket<ServerEvents, ClientEvents>,
		});
		let forwarded = 0;
		const live = () => { forwarded += 1; };
		client.onChatEvent('task', (event) => {
			if (event !== 'prompt_started') return;
			client.onChatEvent('task', live);
			live(); // Ambient handler forwards the event that installed the live handler.
		});
		fake.simulateServerEvent('prompt_started', { chat_id: 'task' });
		assert.equal(forwarded, 1, 'A newly installed handler must not receive the same event twice');
		fake.simulateServerEvent('text_delta', { chat_id: 'task', text: 'Woken up.' });
		assert.equal(forwarded, 2);
		client.close();
	});

test('joins carry the resume cursor and resume_stream opts in to replay only with a seq', async () => {
	const fake = new FakeSocket();
	const cursors = new Map([['live-chat', { stream_id: 'stream-1', last_seq: 41 }]]);
	const client = new ChatSocket({
		url: 'http://runtime.test',
		socketFactory: () => fake as unknown as Socket<ServerEvents, ClientEvents>,
		resumeCursor: (chatId) => cursors.get(chatId) ?? null,
	});
	fake.simulateConnect();
	client.joinChat('live-chat').catch(() => {});
	client.joinChat('idle-chat').catch(() => {});
	const joins = fake.emissions.filter((emission) => emission.event === 'join_chat');
	assert.deepEqual(joins.map((emission) => emission.data), [
		{ chat_id: 'live-chat', stream_id: 'stream-1', last_seq: 41, accept_replay: true },
		{ chat_id: 'idle-chat' },
	]);

	// The cursor is read at emission time, so a rejoin after a reconnect sends
	// wherever the client got to.
	cursors.set('live-chat', { stream_id: 'stream-1', last_seq: 57 });
	fake.simulateDisconnect();
	fake.simulateConnect();
	const rejoin = fake.emissions.filter((emission) => emission.event === 'join_chat').at(-2)!;
	assert.equal(rejoin.data.last_seq, 57);

	client.resumeStream('live-chat', 'stream-1', 57, true).catch(() => {});
	client.resumeStream('live-chat', 'stream-1', null, true).catch(() => {});
	client.resumeStream('live-chat', 'stream-1', 57).catch(() => {});
	const resumes = fake.emissions.filter((emission) => emission.event === 'resume_stream');
	assert.deepEqual(resumes.map((emission) => emission.data), [
		{ chat_id: 'live-chat', stream_id: 'stream-1', last_seq: 57, accept_replay: true },
		{ chat_id: 'live-chat', stream_id: 'stream-1', last_seq: null },
		{ chat_id: 'live-chat', stream_id: 'stream-1', last_seq: 57 },
	]);
	client.close();
});
