import test from 'node:test';
import assert from 'node:assert/strict';

import { emitAcked, JoinCoordinator } from '../../src/streaming-core/socket-acks.js';

type TestAck = { status: string; active_stream_id?: string | null };
type Attempt = { chatId: string; ack: (err: Error | null, ack?: TestAck) => void };

const disconnectError = () => new Error('socket has been disconnected');
const timeoutError = () => new Error('operation has timed out');

function coordinatorHarness() {
	const attempts: Attempt[] = [];
	const desired = new Set<string>();
	let reconnectRequests = 0;
	let connected = true;
	const coordinator = new JoinCoordinator<TestAck>({
		emitJoin: (chatId, callback) => {
			attempts.push({ chatId, ack: callback });
		},
		isConnected: () => connected,
		isDesired: (chatId) => desired.has(chatId),
		requestReconnect: () => {
			reconnectRequests += 1;
		},
		fallbackAck: () => ({ status: 'joined' }),
	});
	const setConnected = (value: boolean) => {
		connected = value;
	};
	return { coordinator, attempts, desired, reconnectRequests: () => reconnectRequests, setConnected };
}

test('concurrent requests for one chat share one emission', async () => {
	const { coordinator, attempts } = coordinatorHarness();
	const first = coordinator.request('chat-1');
	const second = coordinator.request('chat-1');
	assert.strictEqual(second, first);
	assert.equal(attempts.length, 1);
	attempts[0].ack(null, { status: 'joined' });
	assert.deepEqual(await first, { status: 'joined' });
});

test('a payload-less ack resolves with the fallback', async () => {
	const { coordinator, attempts } = coordinatorHarness();
	const join = coordinator.request('chat-1');
	attempts[0].ack(null, undefined);
	assert.deepEqual(await join, { status: 'joined' });
});

test('request while disconnected rejects immediately', async () => {
	const { coordinator, setConnected } = coordinatorHarness();
	setConnected(false);
	await assert.rejects(coordinator.request('chat-1'), /Socket is not connected/);
});

test('a desired request made while disconnected starts reconnecting and stays pending', async () => {
	const { coordinator, attempts, desired, reconnectRequests, setConnected } = coordinatorHarness();
	desired.add('chat-offline');
	setConnected(false);
	const join = coordinator.request('chat-offline');
	let settled = false;
	void join.then(
		() => { settled = true; },
		() => { settled = true; },
	);
	await Promise.resolve();

	assert.equal(attempts.length, 0, 'an offline socket cannot emit the join yet');
	assert.equal(reconnectRequests(), 1, 'the desired join must start transport recovery');
	assert.equal(settled, false, 'the desired join must wait for the replacement connection');

	setConnected(true);
	coordinator.handleConnect(desired);
	assert.equal(attempts.length, 1);
	attempts[0].ack(null, { status: 'joined', active_stream_id: 'stream-recovered' });
	assert.deepEqual(await join, { status: 'joined', active_stream_id: 'stream-recovered' });
});

test('a join survives its connection and re-emits on the next connect', async () => {
	const { coordinator, attempts, desired, setConnected } = coordinatorHarness();
	desired.add('chat-1');
	const join = coordinator.request('chat-1');
	setConnected(false);
	attempts[0].ack(disconnectError());
	setConnected(true);
	coordinator.handleConnect(desired);
	assert.equal(attempts.length, 2, 'reconnect must re-emit the surviving pending');
	attempts[1].ack(null, { status: 'joined', active_stream_id: 'fresh' });
	assert.deepEqual(await join, { status: 'joined', active_stream_id: 'fresh' });
});

test('handleConnect re-enters desired rooms that have no pending join', () => {
	const { coordinator, attempts, desired } = coordinatorHarness();
	desired.add('chat-1');
	desired.add('chat-2');
	coordinator.handleConnect(desired);
	assert.deepEqual(
		attempts.map((attempt) => attempt.chatId),
		['chat-1', 'chat-2'],
	);
	for (const attempt of attempts) attempt.ack(null, { status: 'joined' });
});

test('an attempt timeout rejects the caller', async () => {
	const { coordinator, attempts } = coordinatorHarness();
	const join = coordinator.request('chat-1');
	attempts[0].ack(timeoutError());
	await assert.rejects(join, /joinChat timed out/);
});

test('a desired join resets a half-open transport after its acknowledgement times out', async () => {
	const { coordinator, attempts, desired, reconnectRequests } = coordinatorHarness();
	desired.add('chat-streaming');
	const join = coordinator.request('chat-streaming');
	let settled = false;
	void join.then(
		() => { settled = true; },
		() => { settled = true; },
	);

	// VPN transitions can leave Engine.IO half-open: Socket.IO still reports
	// connected even though the join acknowledgement can no longer arrive.
	attempts[0].ack(timeoutError());
	await Promise.resolve();

	assert.equal(reconnectRequests(), 1, 'the stale transport must be reset');
	assert.equal(settled, false, 'the desired join must remain attached to its caller');

	coordinator.handleConnect(desired);
	assert.equal(attempts.length, 2, 'the join must retry on the replacement connection');
	attempts[1].ack(null, { status: 'joined', active_stream_id: 'stream-recovered' });
	assert.deepEqual(await join, { status: 'joined', active_stream_id: 'stream-recovered' });
});

test('a desired join does not reset transport again after the replacement also times out', async () => {
	const { coordinator, attempts, desired, reconnectRequests } = coordinatorHarness();
	desired.add('chat-persistently-unacknowledged');
	const join = coordinator.request('chat-persistently-unacknowledged');
	const rejected = assert.rejects(
		join,
		/joinChat failed: runtime did not acknowledge after reconnect/,
	);

	attempts[0].ack(timeoutError());
	assert.equal(reconnectRequests(), 1, 'the first timeout may replace a stale VPN transport');
	coordinator.handleConnect(desired);
	attempts[1].ack(timeoutError());

	assert.equal(reconnectRequests(), 1, 'a fresh transport timeout must not start a reset loop');
	await rejected;
});

test('multiple desired joins share one timeout recovery budget', async () => {
	const { coordinator, attempts, desired, reconnectRequests, setConnected } = coordinatorHarness();
	desired.add('chat-a');
	desired.add('chat-b');
	const first = coordinator.request('chat-a');
	const second = coordinator.request('chat-b');
	const rejected = Promise.all([
		assert.rejects(first, /runtime did not acknowledge after reconnect/),
		assert.rejects(second, /runtime did not acknowledge after reconnect/),
	]);

	attempts[0].ack(timeoutError());
	setConnected(false);
	attempts[1].ack(disconnectError());
	assert.equal(reconnectRequests(), 2, 'one reset plus the observed disconnect share recovery');

	setConnected(true);
	coordinator.handleConnect(desired);
	attempts[2].ack(timeoutError());
	attempts[3].ack(timeoutError());

	assert.equal(reconnectRequests(), 2, 'the replacement must not be reset once per room');
	await rejected;
});

test('a desired join still survives a real disconnect after consuming its timeout recovery', async () => {
	const { coordinator, attempts, desired, reconnectRequests, setConnected } = coordinatorHarness();
	desired.add('chat-flaky-after-recovery');
	const join = coordinator.request('chat-flaky-after-recovery');

	attempts[0].ack(timeoutError());
	coordinator.handleConnect(desired);
	setConnected(false);
	attempts[1].ack(disconnectError());
	assert.equal(reconnectRequests(), 2, 'a genuine disconnect must keep using normal recovery');

	setConnected(true);
	coordinator.handleConnect(desired);
	attempts[2].ack(null, { status: 'joined', active_stream_id: 'stream-recovered' });
	assert.deepEqual(await join, { status: 'joined', active_stream_id: 'stream-recovered' });
});

test('a desired join survives an arbitrarily slow reconnect', async (t) => {
	t.mock.timers.enable({ apis: ['setTimeout'] });
	const { coordinator, attempts, desired, setConnected } = coordinatorHarness();
	desired.add('chat-1');
	const originalJoin = coordinator.request('chat-1');
	let settled = false;
	void originalJoin.then(
		() => { settled = true; },
		() => { settled = true; },
	);
	setConnected(false);
	attempts[0].ack(disconnectError());
	t.mock.timers.tick(120_000);
	await Promise.resolve();
	assert.equal(settled, false, 'offline time alone must not fail a desired join');

	setConnected(true);
	coordinator.handleConnect(desired);
	assert.equal(attempts.length, 2, 'reconnect must retry the original desired join');

	const explicitRejoin = coordinator.request('chat-1');
	assert.strictEqual(explicitRejoin, originalJoin);
	assert.equal(attempts.length, 2, 'explicit join must share the surviving join');
	attempts[1].ack(null, { status: 'joined', active_stream_id: 'fresh' });
	assert.deepEqual(await originalJoin, { status: 'joined', active_stream_id: 'fresh' });
	assert.deepEqual(await explicitRejoin, { status: 'joined', active_stream_id: 'fresh' });
});

test('leave rejects a pending with no attempt on the wire', async () => {
	const { coordinator, attempts, desired, setConnected } = coordinatorHarness();
	desired.add('chat-1');
	const join = coordinator.request('chat-1');
	setConnected(false);
	attempts[0].ack(disconnectError());
	desired.delete('chat-1');
	coordinator.leave('chat-1', 'Chat left before join completed');
	await assert.rejects(join, /Chat left before join completed/);
});

test('leave rejects an in-flight attempt and ignores its late ack', async () => {
	const { coordinator, attempts } = coordinatorHarness();
	const join = coordinator.request('chat-1');
	const rejected = assert.rejects(join, /Chat left before join completed/);
	coordinator.leave('chat-1', 'Chat left before join completed');
	attempts[0].ack(null, { status: 'joined' });
	await rejected;
});

test('a late timeout after leave cannot request transport recovery', async () => {
	const { coordinator, attempts, desired, reconnectRequests } = coordinatorHarness();
	desired.add('chat-1');
	const join = coordinator.request('chat-1');
	const rejected = assert.rejects(join, /Chat left before join completed/);
	desired.delete('chat-1');
	coordinator.leave('chat-1', 'Chat left before join completed');
	attempts[0].ack(timeoutError());

	await rejected;
	assert.equal(reconnectRequests(), 0, 'cancelled joins must not reset the shared transport');
});

test('closeAll rejects every pending join', async () => {
	const { coordinator } = coordinatorHarness();
	const first = coordinator.request('chat-1');
	const second = coordinator.request('chat-2');
	coordinator.closeAll('Socket closed before join completed');
	await assert.rejects(first, /Socket closed before join completed/);
	await assert.rejects(second, /Socket closed before join completed/);
});

function fakeAckSocket() {
	const emissions: Array<{
		event: string;
		payload: unknown;
		timeoutMs: number;
		ack: (err: Error | null, ack?: unknown) => void;
	}> = [];
	const socket = {
		connected: true,
		timeout(ms: number) {
			return {
				emit: (event: string, payload: unknown, ack: (err: Error | null, ack?: unknown) => void) => {
					emissions.push({ event, payload, timeoutMs: ms, ack });
				},
			};
		},
	};
	return { socket, emissions };
}

test('emitAcked resolves with the acknowledgement', async () => {
	const { socket, emissions } = fakeAckSocket();
	const result = emitAcked<{ accepted: boolean }>(socket, 'prompt', { chat_id: 'c' }, 'sendPrompt');
	emissions[0].ack(null, { accepted: true });
	assert.deepEqual(await result, { accepted: true });
});

test('emitAcked maps socket.io ack errors to labelled failures', async () => {
	const { socket, emissions } = fakeAckSocket();
	const timedOut = emitAcked(socket, 'prompt', {}, 'sendPrompt');
	emissions[0].ack(timeoutError());
	await assert.rejects(timedOut, /sendPrompt timed out/);

	const dropped = emitAcked(socket, 'prompt', {}, 'sendPrompt');
	emissions[1].ack(disconnectError());
	await assert.rejects(dropped, /sendPrompt failed: socket disconnected before acknowledgement/);
});

test('emitAcked rejects when the socket is not connected', async () => {
	const { socket } = fakeAckSocket();
	socket.connected = false;
	await assert.rejects(emitAcked(socket, 'prompt', {}, 'sendPrompt'), /Socket is not connected/);
});
