import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createInterface } from 'node:readline';
import test, { type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';

import type { Socket } from 'socket.io-client';

import { ChatStreamManager as BindingsManager } from '../packages/runtime-bindings/src/streaming-core/stream-manager.js';
import { budget } from '../packages/runtime-bindings/tests/helpers/deadlines.js';

const prefs = { mode: null, llm_id: 'test-model', extra_tool_server_ids: [] };
const timeoutMs = 5_000;
// Test-side waits stretch on loaded hosts; the client timeouts above do not.
const waitMs = budget(timeoutMs);
// Starting the fixture is a fresh interpreter importing the whole runtime,
// which is a different order of magnitude from the waits above and is what
// gets slow on a loaded CI container.
const startTimeoutMs = budget(120_000);
const delay = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
type ServerEvent = { event: string; chat?: string; duplicate?: boolean };

async function waitFor(predicate: () => boolean | Promise<boolean>, message: string) {
	const deadline = Date.now() + waitMs;
	while (!await predicate()) {
		assert.ok(Date.now() < deadline, message);
		await delay(10);
	}
}

async function startServer(t: TestContext) {
	const python = process.env.CAIRNLY_TEST_PYTHON ?? fileURLToPath(new URL(
		process.platform === 'win32' ? '../apps/runtime/.venv/Scripts/python.exe' : '../apps/runtime/.venv/bin/python',
		import.meta.url,
	));
	const child = spawn(python, [fileURLToPath(new URL('./fixtures/chat-socket-server.py', import.meta.url))], {
		stdio: ['ignore', 'pipe', 'pipe'],
	});
	let stderr = '';
	child.stderr.setEncoding('utf8').on('data', (chunk) => { stderr += chunk; });
	const lines = createInterface({ input: child.stdout });
	t.after(async () => {
		lines.close();
		if (!child.pid || child.exitCode !== null || child.signalCode !== null) return;
		const exited = once(child, 'exit');
		child.kill('SIGTERM');
		const forceStop = setTimeout(() => child.kill('SIGKILL'), 2_000);
		try { await exited; } finally { clearTimeout(forceStop); }
	});
	const url = await new Promise<string>((resolve, reject) => {
		const timer = setTimeout(() => reject(new Error(`Python fixture startup timed out: ${stderr}`)), startTimeoutMs);
		child.once('error', (error) => {
			clearTimeout(timer);
			reject(new Error(`Cannot start Python fixture. Sync runtime/.venv or set CAIRNLY_TEST_PYTHON: ${error.message}`));
		});
		child.once('exit', (code) => {
			clearTimeout(timer);
			reject(new Error(`Python fixture exited (${code}): ${stderr}`));
		});
		lines.once('line', (line) => {
			clearTimeout(timer);
			try { resolve(`http://127.0.0.1:${JSON.parse(line).port}`); } catch (error) { reject(error); }
		});
	});
	return {
		url,
		fault: async (chatId: string, config: Record<string, boolean>) => {
			const response = await fetch(`${url}/fault/${chatId}`, {
				method: 'POST', headers: { 'content-type': 'application/json' },
				body: JSON.stringify(config), signal: AbortSignal.timeout(waitMs),
			});
			assert.equal(response.ok, true);
		},
		events: async () => {
			const response = await fetch(`${url}/state`, { signal: AbortSignal.timeout(waitMs) });
			assert.equal(response.ok, true);
			return await response.json() as ServerEvent[];
		},
		finish: async (chatId: string) => {
			const response = await fetch(`${url}/finish/${chatId}`, { method: 'POST', signal: AbortSignal.timeout(waitMs) });
			assert.equal(response.ok, true);
		},
	};
}

for (const Manager of [BindingsManager]) {
	const label = 'runtime-bindings';
	async function setup(t: TestContext, admissionTimeoutMs = timeoutMs) {
		const errors: Error[] = [];
		const streamErrors: string[] = [];
		const manager = new Manager({
			promptAdmissionTimeoutMs: admissionTimeoutMs,
			promptCommitTimeoutMs: timeoutMs,
			onConnectionError: (error) => errors.push(error),
			onStreamError: (_chatId, error) => streamErrors.push(error),
		});
		t.after(() => manager.disconnect());
		const server = await startServer(t);
		await manager.connect(server.url);
		// Use the real manager/adapter/library. Only shorten transport retry timers;
		// do not mock lifecycle events or the connect guard under regression.
		const internal = manager as unknown as {
			socket: { socket: Socket };
			handleReconnect: () => Promise<void>;
		};
		const raw = internal.socket.socket;
		raw.on('fixture_barrier', (_data: unknown, ack: () => void) => ack());
		// Observe completion without replacing the recovery implementation. This
		// lets repeated-drop cases await all chats' ACKs before the next cycle.
		let recovery = Promise.resolve();
		const handleReconnect = internal.handleReconnect.bind(manager);
		internal.handleReconnect = () => (recovery = handleReconnect());
		raw.io.reconnectionDelay(10).reconnectionDelayMax(10).randomizationFactor(0);
		const send = async (chatId: string, prompt = 'hello') => {
			const result = await manager.send(chatId, prompt, prefs);
			return typeof result === 'boolean' ? result : result.accepted;
		};
		return { ...server, manager, raw, errors, streamErrors, send, finishRecovery: () => recovery };
	}

	for (const active of [false, true]) {
		test(`${label}: ${active ? 'streaming' : 'idle'} reconnect permits foreground connect/send without duplicate handshakes`, { timeout: budget(20_000) }, async (t) => {
			const { manager, raw, errors, streamErrors, send, events, url, finish, finishRecovery } = await setup(t);
			if (active) {
				assert.equal(await send('existing-a'), true);
				assert.equal(await send('existing-b'), true);
			} else {
				await manager.openChat('existing-a');
			}
			// Repeat to cover an already recovered socket, not just its first retry.
			for (let cycle = 1; cycle <= 3; cycle++) {
				const previousProgress = new Map([...manager.getActiveStreamingIds()].map((chatId) =>
					[chatId, JSON.stringify(manager.getState(chatId).messages)],
				));
				const duringHandshake = new Promise<boolean>((resolve, reject) => {
					raw.io.once('reconnect', () => {
						assert.equal(raw.connected, false, 'Engine.IO is open before namespace CONNECT is acknowledged');
						// DesktopStreamRegistry primes connect and then sends concurrently.
						void Promise.all([manager.connect(url), send(`new-${cycle}`)]).then(
							([, accepted]) => resolve(accepted), reject,
						);
					});
				});
				raw.io.engine.close();
				assert.equal(await duringHandshake, true, 'new messages must work without rebuilding renderer state');
				await finishRecovery();
				assert.equal(raw.connected, true);
				assert.equal(raw.active, true, 'the socket must retain its Manager subscriptions');
				for (const [chatId, before] of previousProgress) {
					const after = JSON.stringify(manager.getState(chatId).messages);
					assert.notEqual(after, before, `${chatId} must receive fresh progress`);
					assert.match(after, /Recovered progress/);
				}
			}
			const trace = await events();
			assert.equal(trace.filter((e) => e.duplicate).length, 0);
			assert.equal(trace.filter((e) => e.event === 'handshake').length, 4);
			for (let cycle = 1; cycle <= 3; cycle++) {
				assert.equal(trace.filter((e) => e.event === 'prompt' && e.chat === `new-${cycle}`).length, 1);
			}
			assert.deepEqual(errors, []);
			assert.deepEqual(streamErrors, []);
			await finish('new-3');
			await waitFor(() => manager.getState('new-3').status === 'done', 'stream completion must still reach the renderer');
		});
	}

	test(`${label}: lost prompt commit resumes after reconnect without resubmitting`, { timeout: budget(15_000) }, async (t) => {
		const { manager, send, raw, events, errors, streamErrors } = await setup(t);
		const pending = send('pending', 'drop-before-commit-ack');
		await waitFor(async () => (await events()).some((e) => e.event === 'prompt' && e.chat === 'pending'),
			'the server must receive the prompt before the connection drops');
		raw.io.engine.close();
		const accepted = await pending;
		assert.equal(accepted, true, JSON.stringify({
			trace: await events(), errors: errors.map((error) => error.message), streamErrors,
			connected: raw.connected, active: raw.active, status: manager.getState('pending').status,
		}));
		assert.equal(await send('next'), true);
		assert.equal(raw.active, true);
		assert.equal(manager.getState('pending').status, 'streaming');
		const trace = await events();
		assert.equal(trace.filter((e) => e.duplicate).length, 0);
		assert.equal(trace.filter((e) => e.event === 'prompt' && e.chat === 'pending').length, 1);
		assert.deepEqual(errors, []);
	});

	test(`${label}: terminal namespace rejection remains terminal and a corrected explicit connection works`, { timeout: budget(15_000) }, async (t) => {
		const { manager, raw, url, send, errors } = await setup(t);
		const rejected = new Promise<void>((resolve) => raw.once('connect_error', () => resolve()));
		raw.auth = { token: 'reject' };
		raw.io.engine.close();
		await rejected;
		assert.equal(manager.connected, false);
		assert.equal(raw.active, false);
		assert.equal((errors[0] as Error & { code?: string }).code, 'unauthorized');
		await manager.connect(url, { token: 'corrected' });
		assert.equal(await send('after-auth-refresh'), true);
	});

	test(`${label}: cancelling admission prevents a delayed join from sending the prompt`, { timeout: budget(15_000) }, async (t) => {
		const { manager, send, fault, events } = await setup(t);
		await fault('cancel-admission', { hold_join: true });
		const pending = send('cancel-admission');
		await waitFor(async () => (await events()).some((e) => e.event === 'join'), 'join must be in flight');
		manager.cancel('cancel-admission');
		assert.equal(await Promise.race([pending, delay(250).then(() => 'pending')]), false,
			'Cancel must settle the send while the join is still unavailable');
		await fault('cancel-admission', {});
		assert.equal((await events()).filter((e) => e.event === 'prompt').length, 0);
		assert.equal(await send('cancel-admission'), true, 'another explicit send must remain possible');
	});

	test(`${label}: a second drop during resume cannot orphan an active stream`, { timeout: budget(15_000) }, async (t) => {
		const { manager, send, raw, fault, events } = await setup(t);
		assert.equal(await send('flapping'), true);
		await fault('flapping', { hold_resume: true });
		raw.io.engine.close();
		await waitFor(async () => (await events()).some((e) => e.event === 'resume'), 'resume must be in flight');
		raw.io.engine.close();
		// Release only over the reconnected socket: /fault proves the client
		// consumed the late frames with a barrier round trip on every connected
		// sid, and the sid this drop just killed is still in that set until its
		// server-side teardown runs. Releasing before the reconnect hands the
		// barrier a dead socket: it waits the full call timeout and fails the
		// release with a 500.
		await waitFor(() => raw.connected, 'the second reconnect must complete');
		await fault('flapping', {});
		await waitFor(() => JSON.stringify(manager.getState('flapping').messages).includes('Recovered progress'),
			'the second reconnect must deliver the recovered snapshot');
		assert.equal(manager.getState('flapping').status, 'streaming');
		assert.equal(manager.getState('flapping').activeStreamId, 'stream-flapping');
		assert.match(JSON.stringify(manager.getState('flapping').messages), /Recovered progress/);
	});

	test(`${label}: clearing a chat invalidates an in-flight resume result`, { timeout: budget(15_000) }, async (t) => {
		const { manager, send, raw, fault, events, finishRecovery } = await setup(t);
		assert.equal(await send('clear-resume'), true);
		await fault('clear-resume', { hold_resume: true });
		raw.io.engine.close();
		await waitFor(async () => (await events()).some((e) => e.event === 'resume'), 'resume must be in flight');
		manager.clearChat('clear-resume');
		await fault('clear-resume', {});
		await finishRecovery();
		assert.equal(manager.getState('clear-resume').status, 'idle');
		assert.equal(manager.getState('clear-resume').activeStreamId, null);
		assert.deepEqual(manager.getState('clear-resume').messages, []);
	});

	test(`${label}: one stalled room cannot block other active chats recovering`, { timeout: budget(15_000) }, async (t) => {
		const { manager, send, raw, fault, events } = await setup(t);
		assert.equal(await send('stalled-first'), true);
		assert.equal(await send('healthy-second'), true);
		await fault('stalled-first', { hold_join: true });
		raw.io.engine.close();
		await waitFor(async () => (await events()).filter((e) => e.event === 'join' && e.chat === 'healthy-second').length === 2,
			'the healthy room must be rejoined');
		await waitFor(() => JSON.stringify(manager.getState('healthy-second').messages).includes('Recovered progress'),
			'the healthy room must receive its recovered snapshot');
		assert.match(JSON.stringify(manager.getState('healthy-second').messages), /Recovered progress/,
			'healthy recovery must not wait behind another room\'s acknowledgement');
	});

	test(`${label}: admission timeout preserves the draft and a late join cannot submit it`, { timeout: budget(15_000) }, async (t) => {
		const { manager, send, fault, events } = await setup(t, 100);
		await fault('late-join', { hold_join: true });
		assert.equal(await send('late-join'), false);
		assert.equal(manager.getState('late-join').status, 'error');
		assert.match(manager.getState('late-join').error ?? '', /draft was preserved/i);
		await fault('late-join', {});
		assert.equal((await events()).filter((e) => e.event === 'prompt').length, 0);
		assert.equal(await send('late-join'), true);
	});

	test(`${label}: a rejected duplicate handshake cannot poison subsequent sends`, { timeout: budget(15_000) }, async (t) => {
		const { manager, raw, events, send, errors } = await setup(t);
		await manager.openChat('same-chat');
		const rejected = new Promise<void>((resolve) => raw.once('connect_error', () => resolve()));
		// Bypass the fixed adapter intentionally to test its defensive cleanup
		// against the real library's connected=true / active=false error state.
		raw.io.once('reconnect', () => raw.connect());
		raw.io.engine.close();
		await rejected;
		assert.equal(manager.connected, false);
		assert.equal(raw.active, false);
		assert.equal(errors.length, 1);
		assert.equal(await send('same-chat'), true, 'the existing manager must recover without Cmd+R');
		assert.equal(await send('another-chat'), true);
		assert.equal(raw.active, true);
		assert.equal((await events()).filter((e) => e.duplicate).length, 1, 'only the deliberately injected handshake is duplicated');
	});

	test(`${label}: disconnect while namespace reconnect is pending does not resurrect the manager`, { timeout: budget(15_000) }, async (t) => {
		const { manager, raw } = await setup(t);
		const stopped = new Promise<void>((resolve) => {
			raw.io.once('reconnect', () => {
				manager.disconnect();
				resolve();
			});
		});
		raw.io.engine.close();
		await stopped;
		await waitFor(() => raw.io.engine.readyState === 'closed', 'disconnect must retire the pending transport');
		assert.equal(manager.connected, false);
		assert.equal(raw.active, false);
	});
}
