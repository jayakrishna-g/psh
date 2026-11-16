import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';

import type { Socket } from 'socket.io-client';

import { ChatSocket, type ClientEvents, type ServerEvents } from '../../src/streaming-core/socket.js';
import type { JoinChatAck } from '../../src/core/types.js';

/**
 * Desktop reconnect and transport-reset behavior of ChatSocket. The join/ack
 * mechanics live in `socket-acks.ts` and are covered by `socket.test.ts` and
 * `socket-acks.test.ts`; these cases cover how Desktop joins ride out
 * reconnects, half-open transports, and room-free notifications.
 */

type Emission = {
	event: string;
	ack: ((err: Error | null, ack?: unknown) => void) | null;
	settled: boolean;
};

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

	emit(event: string): this {
		this.emissions.push({ event, ack: null, settled: true });
		return this;
	}

	timeout(_ms: number) {
		return {
			emit: (event: string, _data: Record<string, unknown>, ack: (err: Error | null, ack?: unknown) => void) => {
				const emission: Emission = {
					event,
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

	simulateServerEvent(event: string, payload: unknown): void {
		this.fire(event, payload);
	}

	private fire(event: string, ...args: unknown[]): void {
		for (const fn of [...(this.handlers.get(event) ?? [])]) fn(...args);
	}
}
test('joinChat follows reconnect, shares its ACK, and re-fetches on the next join', async () => {
	const fake = new FakeSocket();
	const client = new ChatSocket({
		url: 'http://runtime.test',
		socketFactory: () => fake as unknown as Socket<ServerEvents, ClientEvents>,
	});
	const joins = () => fake.emissions.filter((emission) => emission.event === 'join_chat');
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

	const freshJoin = client.joinChat('chat-reconnect');
	assert.equal(joins().length, 3, 'a settled join must not be cached');
	joins()[2].ack!(null, { status: 'joined', active_stream_id: null });
	assert.deepEqual(await freshJoin, { status: 'joined', active_stream_id: null });
});

test('Desktop join started while disconnected waits for the next connection', async () => {
	const fake = new FakeSocket();
	const client = new ChatSocket({
		url: 'http://runtime.test',
		socketFactory: () => fake as unknown as Socket<ServerEvents, ClientEvents>,
	});
	const joins = () => fake.emissions.filter((emission) => emission.event === 'join_chat');
	const join = client.joinChat('chat-offline-race');
	join.catch(() => {});

	assert.equal(fake.connectCalls, 1);
	assert.equal(joins().length, 0);

	fake.simulateConnect();
	assert.equal(joins().length, 1);
	joins()[0].ack!(null, { status: 'joined', active_stream_id: 'stream-recovered' });
	assert.deepEqual(await join, { status: 'joined', active_stream_id: 'stream-recovered' });
});

test('Desktop join remains pending through a slow reconnect', async (t) => {
	t.mock.timers.enable({ apis: ['setTimeout'] });
	const fake = new FakeSocket();
	const client = new ChatSocket({
		url: 'http://runtime.test',
		socketFactory: () => fake as unknown as Socket<ServerEvents, ClientEvents>,
	});
	const joins = () => fake.emissions.filter((emission) => emission.event === 'join_chat');
	fake.simulateConnect();

	const originalJoin = client.joinChat('chat-slow-reconnect');
	let settled = false;
	void originalJoin.then(
		() => { settled = true; },
		() => { settled = true; },
	);
	fake.simulateDisconnect();
	t.mock.timers.tick(120_000);
	await Promise.resolve();
	assert.equal(settled, false, 'offline time alone must not fail a desired join');

	fake.simulateConnect();
	assert.equal(joins().length, 2);
	joins()[1].ack!(null, { status: 'joined', active_stream_id: 'fresh-stream' });
	assert.deepEqual(await originalJoin, {
		status: 'joined',
		active_stream_id: 'fresh-stream',
	});
});

test('Desktop terminal connection error rejects a join waiting for reconnect', async () => {
	const fake = new FakeSocket();
	const client = new ChatSocket({
		url: 'http://runtime.test',
		socketFactory: () => fake as unknown as Socket<ServerEvents, ClientEvents>,
	});
	fake.simulateConnect();

	const join = client.joinChat('chat-terminal-reconnect');
	fake.simulateDisconnect();
	fake.active = false;
	fake.simulateConnectError(new Error('authentication rejected'));

	await assert.rejects(join, /joinChat failed: authentication rejected/);
});

test('Desktop retryable connection error leaves the join pending for reconnect', async () => {
	const fake = new FakeSocket();
	const client = new ChatSocket({
		url: 'http://runtime.test',
		socketFactory: () => fake as unknown as Socket<ServerEvents, ClientEvents>,
	});
	const joins = () => fake.emissions.filter((emission) => emission.event === 'join_chat');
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
	assert.equal(settled, false);

	fake.simulateConnect();
	joins()[1].ack!(null, { status: 'joined', active_stream_id: 'stream-recovered' });
	assert.deepEqual(await join, { status: 'joined', active_stream_id: 'stream-recovered' });
});

test('Desktop joins wait for the active reconnect after generic transport timeouts', async () => {
	const fake = new FakeSocket();
	const client = new ChatSocket({
		url: 'http://runtime.test',
		socketFactory: () => fake as unknown as Socket<ServerEvents, ClientEvents>,
	});
	const joins = () => fake.emissions.filter((emission) => emission.event === 'join_chat');
	fake.simulateConnect();

	const first = client.joinChat('chat-timeout-a');
	const second = client.joinChat('chat-timeout-b');
	first.catch(() => {});
	second.catch(() => {});

	fake.connected = false;
	joins()[0].ack!(new Error('operation has timed out'));
	joins()[1].ack!(new Error('operation has timed out'));
	assert.equal(fake.connectCalls, 0, 'failed joins must wait for Socket.IO\'s active reconnect');

	fake.simulateConnect();
	assert.equal(joins().length, 4, 'both desired joins must retry after reconnect');
	joins()[2].ack!(null, { status: 'joined', active_stream_id: 'stream-a' });
	joins()[3].ack!(null, { status: 'joined', active_stream_id: 'stream-b' });

	assert.deepEqual(await first, { status: 'joined', active_stream_id: 'stream-a' });
	assert.deepEqual(await second, { status: 'joined', active_stream_id: 'stream-b' });
});
test('Desktop resets a half-open VPN transport while rejoining an active stream', async () => {
	const fake = new FakeSocket();
	const client = new ChatSocket({
		url: 'http://runtime.test',
		socketFactory: () => fake as unknown as Socket<ServerEvents, ClientEvents>,
	});
	const joins = () => fake.emissions.filter((emission) => emission.event === 'join_chat');
	fake.simulateConnect();

	const initialJoin = client.joinChat('chat-streaming');
	joins()[0].ack!(null, { status: 'joined', active_stream_id: 'stream-live' });
	await initialJoin;

	fake.simulateDisconnect();
	fake.simulateConnect();
	const rejoin = client.joinChat('chat-streaming');
	let settled = false;
	void rejoin.then(
		() => { settled = true; },
		() => { settled = true; },
	);
	joins()[1].ack!(new Error('operation has timed out'));
	await Promise.resolve();

	assert.equal(fake.transportCloseCalls, 1);
	assert.equal(settled, false);

	fake.simulateConnect();
	assert.equal(joins().length, 3);
	joins()[2].ack!(null, { status: 'joined', active_stream_id: 'stream-live' });
	assert.deepEqual(await rejoin, { status: 'joined', active_stream_id: 'stream-live' });
});

test('Desktop stops resetting transport after the replacement join also times out', async () => {
	const fake = new FakeSocket();
	const client = new ChatSocket({
		url: 'http://runtime.test',
		socketFactory: () => fake as unknown as Socket<ServerEvents, ClientEvents>,
	});
	const joins = () => fake.emissions.filter((emission) => emission.event === 'join_chat');
	fake.simulateConnect();

	const join = client.joinChat('chat-persistently-unacknowledged');
	const rejected = assert.rejects(
		join,
		/joinChat failed: runtime did not acknowledge after reconnect/,
	);
	joins()[0].ack!(new Error('operation has timed out'));
	assert.equal(fake.transportCloseCalls, 1);

	fake.simulateConnect();
	joins()[1].ack!(new Error('operation has timed out'));
	assert.equal(fake.transportCloseCalls, 1);
	await rejected;
});

test('Desktop persistent multi-room timeouts share one transport reset', async () => {
	const fake = new FakeSocket();
	const client = new ChatSocket({
		url: 'http://runtime.test',
		socketFactory: () => fake as unknown as Socket<ServerEvents, ClientEvents>,
	});
	const joins = () => fake.emissions.filter((emission) => emission.event === 'join_chat');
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
	joins()[2].ack!(new Error('operation has timed out'));
	joins()[3].ack!(new Error('operation has timed out'));
	assert.equal(fake.transportCloseCalls, 1);
	await rejected;
});

test('Desktop simultaneous half-open joins reset once and all rejoin', async () => {
	const fake = new FakeSocket();
	const client = new ChatSocket({
		url: 'http://runtime.test',
		socketFactory: () => fake as unknown as Socket<ServerEvents, ClientEvents>,
	});
	const joins = () => fake.emissions.filter((emission) => emission.event === 'join_chat');
	fake.simulateConnect();

	const first = client.joinChat('chat-half-open-a');
	const second = client.joinChat('chat-half-open-b');
	first.catch(() => {});
	second.catch(() => {});
	joins()[0].ack!(new Error('operation has timed out'));
	assert.equal(fake.transportCloseCalls, 1);

	fake.simulateConnect();
	assert.equal(joins().length, 4);
	joins()[2].ack!(null, { status: 'joined', active_stream_id: 'stream-a' });
	joins()[3].ack!(null, { status: 'joined', active_stream_id: 'stream-b' });
	assert.deepEqual(await first, { status: 'joined', active_stream_id: 'stream-a' });
	assert.deepEqual(await second, { status: 'joined', active_stream_id: 'stream-b' });
});
test('Desktop background-task stop resolves the runtime acknowledgement', async () => {
	const fake = new FakeSocket();
	const client = new ChatSocket({
		url: 'http://runtime.test',
		socketFactory: () => fake as unknown as Socket<ServerEvents, ClientEvents>,
	});
	fake.simulateConnect();

	const stopped = client.killBackgroundTask('chat-stop', 'shell-1');
	const emission = fake.emissions.find((candidate) => candidate.event === 'kill_background_task');
	assert.ok(emission?.ack);
	emission.ack(null, { status: 'ok', killed: true });
	assert.equal(await stopped, true);
});

for (const [name, SocketClass] of [['runtime-bindings', ChatSocket]] as const) {
	test(`${name}: file watches reconnect once and stop without buffering stale unwatch requests`, () => {
		const fake = new FakeSocket();
		const events: unknown[] = [];
		const client = new SocketClass({
			url: 'http://runtime.test',
			socketFactory: () => fake as unknown as Socket<ServerEvents, ClientEvents>,
			onWorkspaceFilesChanged: (data) => events.push(data),
		});
		client.watchWorkspaceFiles('ws');
		assert.equal(fake.emissions.length, 0);
		fake.simulateConnect();
		client.watchWorkspaceFiles('ws');
		assert.equal(fake.emissions.filter(e => e.event === 'watch_workspace_files').length, 1);
		fake.simulateServerEvent('workspace_files_changed', { workspace_id: 'other', paths: ['secret'], resync: false });
		assert.equal(events.length, 0);
		fake.simulateServerEvent('workspace_files_changed', { workspace_id: 'ws', paths: ['file.ts'], resync: false });
		assert.equal(events.length, 1);
		fake.simulateDisconnect();
		fake.simulateConnect();
		assert.equal(fake.emissions.filter(e => e.event === 'watch_workspace_files').length, 2);
		client.unwatchWorkspaceFiles('ws');
		assert.equal(fake.emissions.filter(e => e.event === 'unwatch_workspace_files').length, 1);
		fake.simulateServerEvent('workspace_files_changed', { workspace_id: 'ws', paths: ['late'], resync: false });
		assert.equal(events.length, 1);
		client.watchWorkspaceFiles('ws');
		fake.simulateDisconnect();
		client.unwatchWorkspaceFiles('ws');
		fake.simulateConnect();
		assert.equal(fake.emissions.filter(e => e.event === 'watch_workspace_files').length, 3);
		assert.equal(fake.emissions.filter(e => e.event === 'unwatch_workspace_files').length, 1);
		client.close();
	});

	test(`${name}: scheduler metric samples are forwarded without joining a chat`, () => {
		const fake = new FakeSocket();
		const received: unknown[] = [];
		new SocketClass({
			url: 'http://runtime.test',
			onSchedulerMetric: (payload) => received.push(payload),
			socketFactory: () => fake as unknown as Socket<ServerEvents, ClientEvents>,
		});

		const sample = {
			kind: 'counter',
			name: 'zod.scheduler.job',
			value: 1,
			tags: { job_id: 'runtime.log_pruning', status: 'succeeded' },
		};
		fake.simulateServerEvent('scheduler_metric', sample);
		fake.simulateServerEvent('scheduler_metric', {});

		assert.deepEqual(received, [sample]);
	});
}
