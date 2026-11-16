import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import test from 'node:test';

import { Server as SocketIOServer, type Socket as ServerSocket } from 'socket.io';
import { io, type Socket } from 'socket.io-client';
import { ChatStreamManager as RuntimeStreamManager } from '../../src/streaming-core/stream-manager.js';

import {
	ChatSocket,
	type ChatSocketOptions,
	type ClientEvents,
	type ServerEvents,
} from '../../src/streaming-core/socket.js';

const TEST_ACK_TIMEOUT_MS = 200;
const TEST_WAIT_TIMEOUT_MS = 5_000;

for (const [name, StreamManager] of [
	['runtime-bindings', RuntimeStreamManager],
] as const) {
	test(`${name}: shared file watches survive socket replacement and release the final listener`, async (t) => {
		let watches = 0;
		let unwatches = 0;
		let peer!: ServerSocket;
		const server = await startServer((socket) => {
			peer = socket;
			socket.on('watch_workspace_files', ({ workspace_id }) => {
				watches++;
				socket.emit('workspace_files_changed', { workspace_id, paths: [], resync: true });
			});
			socket.on('unwatch_workspace_files', () => { unwatches++; });
		});
		const manager = new StreamManager();
		t.after(async () => { manager.disconnect(); await server.close(); });
		const first: unknown[] = [];
		const second: unknown[] = [];
		const stopFirst = manager.watchWorkspaceFiles('ws', (event) => first.push(event));
		const stopSecond = manager.watchWorkspaceFiles('ws', (event) => second.push(event));
		t.after(stopFirst);
		t.after(stopSecond);
		await manager.connect(server.url);
		await waitFor(() => first.length === 1 && second.length === 1, 'both consumers should receive the initial resync');
		assert.equal(watches, 1);
		stopFirst();
		peer.emit('workspace_files_changed', { workspace_id: 'ws', paths: ['live.py'], resync: false });
		await waitFor(() => second.length === 2, 'the remaining consumer should keep receiving changes');
		assert.equal(first.length, 1);
		assert.equal(unwatches, 0);
		manager.disconnect({ preserveState: true });
		await manager.connect(server.url);
		await waitFor(() => second.length === 3, 'replacing the socket should restore the live watch');
		assert.equal(watches, 2);
		assert.equal(first.length, 1);
		stopSecond();
		stopSecond();
		await waitFor(() => unwatches === 1, 'the last consumer should stop the server watch exactly once');
	});
}

type RunningServer = {
	url: string;
	close: () => Promise<void>;
};

async function startServer(
	onConnection: (socket: ServerSocket) => void,
): Promise<RunningServer> {
	const http = createServer();
	const socketServer = new SocketIOServer(http, { transports: ['websocket'] });
	socketServer.on('connection', onConnection);
	await new Promise<void>((resolve, reject) => {
		http.once('error', reject);
		http.listen(0, '127.0.0.1', () => {
			http.off('error', reject);
			resolve();
		});
	});
	const address = http.address();
	if (!address || typeof address === 'string') {
		throw new Error('Socket.IO test server has no TCP address');
	}
	return {
		url: `http://127.0.0.1:${address.port}`,
		close: () => new Promise<void>((resolve) => socketServer.close(() => resolve())),
	};
}

function realSocketFactory(autoConnect = true): NonNullable<ChatSocketOptions['socketFactory']> {
	return (url, options) => {
		const socket = io(url, {
			...options,
			autoConnect,
			randomizationFactor: 0,
			reconnectionDelay: 10,
			reconnectionDelayMax: 10,
			timeout: 500,
		}) as Socket<ServerEvents, ClientEvents>;
		const timeout = socket.timeout.bind(socket);
		// Production keeps the 30-second acknowledgement budget. This real
		// transport test compresses only that timer so the failure/reconnect
		// sequence remains practical in the normal unit-test suite.
		socket.timeout = ((timeoutMs: number) =>
			timeout(Math.min(timeoutMs, TEST_ACK_TIMEOUT_MS))) as typeof socket.timeout;
		return socket;
	};
}

async function waitFor(
	predicate: () => boolean,
	message: string,
	timeoutMs = TEST_WAIT_TIMEOUT_MS,
): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	while (!predicate()) {
		if (Date.now() >= deadline) throw new Error(message);
		await new Promise((resolve) => setTimeout(resolve, 10));
	}
}

test('canonical composer changes reach an open runtime chat without a new turn', async (t) => {
	let peer!: ServerSocket;
	const server = await startServer((socket) => { peer = socket; });
	const manager = new RuntimeStreamManager();
	t.after(async () => { manager.disconnect(); await server.close(); });
	await manager.connect(server.url);
	manager.updateChat('chat-settings', {
		chat_id: 'chat-settings', workspace_id: 'workspace-settings', title: 'Settings',
		status: 'active', is_pinned: false, metadata: {}, extra: {},
		model: 'model-original',
		composer_preferences: { mode: 'edit', llm_id: 'model-original', extra_tool_server_ids: [] },
		tool_count: 0, local_tools: [], warnings: [],
	});
	const preferences = {
		mode: 'plan', llm_id: 'model-reasoning', thinking_level: 'low',
		extra_tool_server_ids: [], disabled_mcp_server_ids: ['disabled-tool'],
	};
	peer.emit('chat_preferences_updated', {
		workspace_id: 'workspace-settings', chat_id: 'chat-settings', composer_preferences: preferences,
	});
	await waitFor(
		() => manager.getState('chat-settings').chat?.composer_preferences.mode === 'plan',
		'open chat should receive the canonical composer preferences',
	);
	assert.deepEqual(manager.getState('chat-settings').chat?.composer_preferences, preferences);
	assert.equal(manager.getState('chat-settings').status, 'idle');
	assert.equal(manager.getState('chat-settings').messages.length, 0);
	manager.updateChat('chat-barrier', { ...manager.getState('chat-settings').chat!, chat_id: 'chat-barrier' });
	peer.emit('chat_preferences_updated', {
		workspace_id: 'another-workspace', chat_id: 'chat-settings',
		composer_preferences: { ...preferences, mode: 'dangerous-edit' },
	});
	// Socket.IO preserves frame order. Observe a later, independent update so
	// the foreign-workspace frame has been processed before the negative check.
	peer.emit('chat_preferences_updated', {
		workspace_id: 'workspace-settings', chat_id: 'chat-barrier',
		composer_preferences: { ...preferences, mode: 'dangerous-edit' },
	});
	await waitFor(() => manager.getState('chat-barrier').chat?.composer_preferences.mode === 'dangerous-edit',
		'the later update should reach the other open chat');
	assert.equal(manager.getState('chat-settings').chat?.composer_preferences.mode, 'plan');
});

test('real Socket.IO connects an initially offline desired join and returns fresh state', async (t) => {
	let connections = 0;
	let joins = 0;
	const server = await startServer((socket) => {
		connections += 1;
		socket.on('join_chat', (data: { chat_id: string }, ack: (value: unknown) => void) => {
			joins += 1;
			ack({ status: 'joined', active_stream_id: `stream-${data.chat_id}` });
		});
	});
	t.after(server.close);

	const client = new ChatSocket({
		url: server.url,
		socketFactory: realSocketFactory(false),
	});
	t.after(() => client.close());

	assert.equal(client.connected, false);
	const ack = await client.joinChat('offline');
	assert.deepEqual(ack, { status: 'joined', active_stream_id: 'stream-offline' });
	assert.equal(connections, 1);
	assert.equal(joins, 1);
});

test('real Socket.IO survives a transport drop during join and re-emits on reconnect', async (t) => {
	let connections = 0;
	let joins = 0;
	const server = await startServer((socket) => {
		connections += 1;
		socket.on('join_chat', (_data: unknown, ack: (value: unknown) => void) => {
			joins += 1;
			if (joins === 1) {
				setImmediate(() => socket.conn.close());
				return;
			}
			ack({ status: 'joined', active_stream_id: 'stream-after-drop' });
		});
	});
	t.after(server.close);

	const client = new ChatSocket({ url: server.url, socketFactory: realSocketFactory() });
	t.after(() => client.close());
	await client.waitUntilConnected(TEST_WAIT_TIMEOUT_MS);

	assert.deepEqual(await client.joinChat('mid-flight-drop'), {
		status: 'joined',
		active_stream_id: 'stream-after-drop',
	});
	assert.equal(connections, 2);
	assert.equal(joins, 2);
});

test('real Socket.IO replaces one half-open transport and delivers the stream snapshot', async (t) => {
	let connections = 0;
	let disconnects = 0;
	let joins = 0;
	const server = await startServer((socket) => {
		connections += 1;
		socket.on('disconnect', () => {
			disconnects += 1;
		});
		socket.on('join_chat', (data: { chat_id: string }, ack: (value: unknown) => void) => {
			joins += 1;
			if (joins === 1) return;
			const snapshot = {
				type: 'stream_snapshot',
				chat_id: data.chat_id,
				stream_id: 'stream-live',
				status: 'streaming',
				seq: 42,
				assistant_content: 'still running',
			};
			socket.emit('stream_snapshot', snapshot);
			ack({ status: 'joined', active_stream_id: 'stream-live', snapshot });
		});
	});
	t.after(server.close);

	const client = new ChatSocket({ url: server.url, socketFactory: realSocketFactory() });
	t.after(() => client.close());
	await client.waitUntilConnected(TEST_WAIT_TIMEOUT_MS);
	const snapshots: Record<string, unknown>[] = [];
	client.onChatEvent('half-open', (event, data) => {
		if (event === 'stream_snapshot') snapshots.push(data);
	});

	const ack = await client.joinChat('half-open');
	assert.equal(ack.active_stream_id, 'stream-live');
	assert.equal(ack.snapshot?.seq, 42);
	assert.equal(snapshots.length, 1);
	assert.equal(snapshots[0].assistant_content, 'still running');
	assert.equal(connections, 2, 'the stale transport must be replaced exactly once');
	assert.equal(disconnects, 1);
	assert.equal(joins, 2);
});

test('real Socket.IO stops when the replacement also never acknowledges', async (t) => {
	let connections = 0;
	let disconnects = 0;
	let joins = 0;
	const server = await startServer((socket) => {
		connections += 1;
		socket.on('disconnect', () => {
			disconnects += 1;
		});
		socket.on('join_chat', () => {
			joins += 1;
		});
	});
	t.after(server.close);

	const client = new ChatSocket({ url: server.url, socketFactory: realSocketFactory() });
	t.after(() => client.close());
	await client.waitUntilConnected(TEST_WAIT_TIMEOUT_MS);

	await assert.rejects(
		client.joinChat('never-acknowledged'),
		/joinChat failed: runtime did not acknowledge after reconnect/,
	);
	await waitFor(() => client.connected, 'replacement Socket.IO transport did not stay connected');
	const settledCounts = { connections, disconnects, joins };
	await new Promise((resolve) => setTimeout(resolve, TEST_ACK_TIMEOUT_MS * 3));

	assert.deepEqual(
		{ connections, disconnects, joins },
		settledCounts,
		'a persistently unresponsive room must not churn the shared transport',
	);
	assert.deepEqual(settledCounts, { connections: 2, disconnects: 1, joins: 2 });
});

test('real Socket.IO bounds persistent multi-room timeouts to one shared recovery', async (t) => {
	let connections = 0;
	let disconnects = 0;
	let joins = 0;
	const server = await startServer((socket) => {
		connections += 1;
		socket.on('disconnect', () => {
			disconnects += 1;
		});
		socket.on('join_chat', () => {
			joins += 1;
		});
	});
	t.after(server.close);

	const client = new ChatSocket({ url: server.url, socketFactory: realSocketFactory() });
	t.after(() => client.close());
	await client.waitUntilConnected(TEST_WAIT_TIMEOUT_MS);

	const results = await Promise.allSettled([
		client.joinChat('never-acknowledged-a'),
		client.joinChat('never-acknowledged-b'),
	]);
	assert.deepEqual(
		results.map((result) => result.status),
		['rejected', 'rejected'],
	);
	await new Promise((resolve) => setTimeout(resolve, TEST_ACK_TIMEOUT_MS * 3));

	assert.deepEqual(
		{ connections, disconnects, joins },
		{ connections: 2, disconnects: 1, joins: 4 },
		'all rooms affected by one half-open transport must share its single recovery budget',
	);
	assert.equal(client.connected, true, 'the healthy replacement transport must remain available');
});
