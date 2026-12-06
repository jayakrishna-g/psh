import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import type { Socket } from 'socket.io-client';

import { ChatStreamManager as BindingsManager } from '../packages/runtime-bindings/src/streaming-core/stream-manager.js';
import { configureRuntimeClientIdentity, runtimeClientIdentity } from '../packages/runtime-bindings/src/core/client-identity.js';
import { startPythonServer } from './fixtures/python-server.mjs';
import { networkProxy } from './fixtures/network-proxy.mjs';
import { budget } from '../packages/runtime-bindings/tests/helpers/deadlines.js';

const fixture = new URL('../apps/runtime/tests/integration/socket_runtime_fixture.py', import.meta.url);
const prefs = { mode: null, llm_id: 'mock-llm', extra_tool_server_ids: [] };
const delay = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
async function waitFor(predicate: () => boolean | Promise<boolean>, message: string, timeoutMs = budget(10_000)) {
	const deadline = Date.now() + timeoutMs;
	while (!await predicate()) {
		assert.ok(Date.now() < deadline, message);
		await delay(20);
	}
}

for (const Manager of [BindingsManager]) {
	const label = 'runtime-bindings';
	async function setup(t: TestContext, promptCommitTimeoutMs = 5_000, serverEnv: Record<string, string> = {}) {
		const root = await mkdtemp(join(tmpdir(), 'cairnly-runtime-reconnect-'));
		// Cleanup order is explicit: disconnect clients and stop our processes
		// before removing only the test-owned database directory.
		const servers: Awaited<ReturnType<typeof startPythonServer>>[] = [];
		const previousIdentity = { ...runtimeClientIdentity() };
		const errors: Array<Error & { code?: string; terminal?: boolean }> = [];
		const managerOptions = { promptAdmissionTimeoutMs: 5_000, promptCommitTimeoutMs,
			onConnectionError: (error: Error & { code?: string; terminal?: boolean }) => errors.push(error) };
		const manager = new Manager(managerOptions);
		t.after(async () => {
			manager.disconnect();
			await Promise.all(servers.map((server) => server.stop()));
			configureRuntimeClientIdentity(previousIdentity);
			await rm(root, { recursive: true, force: true });
		});
		const launch = async (port?: number) => {
			const server = await startPythonServer(t, fixture, {
				CAIRNLY_RECONNECT_TEST_ROOT: root,
				...serverEnv,
				...(port === undefined ? {} : { CAIRNLY_RECONNECT_TEST_PORT: String(port) }),
			});
			servers.push(server);
			return server;
		};
		const server = await launch();
		const network = await networkProxy(t, server.url);
		configureRuntimeClientIdentity({ name: 'desktop', version: server.info.version!, variant: server.info.variant! });
		await manager.connect(network.url);
		const raw = (manager as unknown as { socket: { socket: Socket } }).socket.socket;
		raw.io.reconnectionDelay(20).reconnectionDelayMax(50).randomizationFactor(0);
		const send = async (chatId: string, prompt = 'Hello') => {
			const result = await manager.send(chatId, prompt, prefs);
			return typeof result === 'boolean' ? result : result.accepted;
		};
		return { server, launch, manager, raw, send, network, errors, managerOptions };
	}

	for (const timeoutFirst of [false, true]) {
		test(`${label}: real durable commit ${timeoutFirst ? 'after timeout deduplicates explicit retry' : 'while offline confirms the original send'}`, { timeout: budget(40_000) }, async (t) => {
			// Without timeoutFirst the whole outage (admission, disconnect, offline
			// commit, reconnect) must fit inside the commit window. It takes about a
			// second on an idle host, but a fixed 5 s window ran out on loaded CI
			// hosts, so it stretches with the other deadlines.
			// With timeoutFirst this window is spent twice: once deliberately
			// (the held build makes the first send time out) and once by the
			// retry, whose acknowledgement is a real reconnect round trip. A
			// fixed 350 ms retry window expired on loaded CI hosts and reported
			// a lost commit, so it stretches too. A longer window never changes
			// the premise: a build that is held open can only ever time out.
			const { server, manager, raw, send, network, managerOptions } = await setup(t, timeoutFirst ? budget(350) : budget(10_000));
			await server.request('/seed/durable', {});
			await server.request('/control/durable', { hold_build: true });
			let settled = false;
			const pending = send('durable', 'Exactly once').finally(() => { settled = true; });
			await waitFor(async () => Boolean((await server.request('/state/durable')).snapshot?.submission_id), 'SDK must accept the prompt before losing commit confirmation');
			if (timeoutFirst) {
				assert.equal(await pending, false, 'unconfirmed prompt must return its draft');
				// Only the first send is forced to time out. Give the explicit retry
				// the normal commit budget while still requiring exactly-once delivery.
				managerOptions.promptCommitTimeoutMs = 5_000;
			}
			network.disconnect();
			await waitFor(() => !raw.connected, 'network must drop before durable commit');
			await server.request('/control/durable', { release_build: true, finish: true });
			await waitFor(async () => (await server.request('/state/durable')).snapshot?.status === 'done', 'Runtime must commit and complete while client is offline');
			if (!timeoutFirst) assert.equal(settled, false, 'the commit window must still be open when the network returns');
			network.reconnect();
			if (timeoutFirst) assert.equal(await send('durable', 'Exactly once'), true,
				`retry must recover the existing committed submission: ${manager.getState('durable').error}`);
			else assert.equal(await pending, true, 'reconnect snapshot must resolve the original send');
			await waitFor(() => manager.getState('durable').status === 'done', 'completion must leave a usable client');
			const state = await server.request('/state/durable');
			assert.equal(state.model_calls, 1, 'a lost confirmation must never rerun the prompt');
			assert.equal(state.history.filter((line: { ui?: { submission_id?: string } }) => line.ui?.submission_id).length, 1);
		});
	}

	test('real upstream TCP stall reaches the production 300-second deadline and releases Runtime', { timeout: budget(330_000) }, async (t) => {
		const { server, manager, send } = await setup(t);
		await server.request('/seed/stall', {});
		await server.request('/control/stall', { network_stall: true });
		assert.equal(await send('stall'), true);
		const started = Date.now();
		await waitFor(() => manager.getState('stall').status === 'error', 'silent upstream must not leave Thinking forever', budget(315_000));
		assert.ok(Date.now() - started >= 299_000, 'test must exercise the real read deadline');
		await waitFor(async () => !(await server.request('/state/stall')).active, 'Runtime must release the failed turn');
		await server.request('/control/stall', { network_stall: false, finish: true });
		assert.equal(await send('stall', 'Retry on recovered upstream'), true);
		await waitFor(() => manager.getState('stall').status === 'done', 'recovered upstream must work without reload');
	});

	for (const rejection of ['auth', 'version'] as const) {
		test(`${label}: real Runtime ${rejection} rejection is actionable and corrected credentials reconnect`, { timeout: budget(40_000) }, async (t) => {
			const { server, manager, raw, send, network, errors } = await setup(t);
			await server.request(`/seed/${rejection}`, {});
			await server.request('/seed/accepted-before-rejection', {});
			assert.equal(await send('accepted-before-rejection'), true);
			await waitFor(() => JSON.stringify(manager.getState('accepted-before-rejection').messages).includes('Partial response.'), 'existing turn must be streaming');
			if (rejection === 'auth') await server.request(`/control/${rejection}`, { auth_token: 'rotated-test-token' });
			else configureRuntimeClientIdentity({ version: '0.0.0' });
			network.disconnect();
			await waitFor(() => !raw.connected, 'transport must disconnect before reauthentication');
			network.reconnect();
			assert.equal(await send(rejection), false, 'rejected prompt must return to the composer');
			const terminal = errors.find((error) => error.terminal);
			assert.equal(terminal?.code, rejection === 'auth' ? 'unauthorized' : 'client_version_incompatible', 'Desktop needs a structured reason to show sign-in/update recovery');
			assert.equal(manager.getState(rejection).status, 'error');
			assert.equal(manager.getState('accepted-before-rejection').status, 'error', 'terminal connection rejection must not leave older turns in Thinking');
			assert.ok(manager.getState('accepted-before-rejection').activeStreamId, 'retain the accepted turn identity for recovery after credentials are repaired');
			assert.equal((await server.request(`/state/${rejection}`)).model_calls, 0);
			configureRuntimeClientIdentity({ version: server.info.version! });
			await manager.connect(network.url, rejection === 'auth' ? { token: 'rotated-test-token' } : {});
			await server.request('/control/accepted-before-rejection', { finish: true });
			await waitFor(() => manager.getState('accepted-before-rejection').status === 'done', 'existing accepted turn must recover after credentials are repaired');
			await server.request(`/control/${rejection}`, { finish: true });
			assert.equal(await send(rejection), true);
			await waitFor(() => manager.getState(rejection).status === 'done', 'corrected explicit connection must work');
		});
	}

	test(`${label}: real Runtime persists a turn, completes while offline, and accepts the next prompt`, { timeout: budget(40_000) }, async (t) => {
		const { server, manager, raw, send, network } = await setup(t);
		await server.request('/seed/offline', {});
		assert.equal(await send('offline'), true);
		await waitFor(() => JSON.stringify(manager.getState('offline').messages).includes('Partial response.'), 'real model must stream to client');
		network.disconnect();
		await waitFor(() => !raw.connected, 'network outage must disconnect transport');
		await server.request('/control/offline', { finish: true });
		await waitFor(async () => (await server.request('/state/offline')).snapshot?.status === 'done', 'Runtime must finish independently of the transport');
		network.reconnect();
		await waitFor(() => manager.getState('offline').status === 'done', 'terminal snapshot must clear Thinking without reload');
		assert.match(JSON.stringify(manager.getState('offline').messages), /Finished response/);
		assert.equal(await send('offline', 'Next prompt'), true);
		await waitFor(() => manager.getState('offline').status === 'done', 'next prompt must complete');
		const state = await server.request('/state/offline');
		assert.equal(state.model_calls, 2);
		assert.equal(state.history.filter((line: { ui?: { submission_id?: string } }) => line.ui?.submission_id).length, 2);
	});

	test(`${label}: real Runtime crash/restart terminates the old stream and a new prompt works`, { timeout: budget(60_000) }, async (t) => {
		const { server, launch, manager, raw, send } = await setup(t);
		await server.request('/seed/restart', {});
		assert.equal(await send('restart'), true);
		await waitFor(() => JSON.stringify(manager.getState('restart').messages).includes('Partial response.'), 'turn must start before Runtime crashes');
		await server.stop(true);
		await waitFor(() => !raw.connected, 'Runtime crash must disconnect transport');
		const restarted = await launch(server.info.port);
		await restarted.request('/seed/restart', {});
		await waitFor(() => manager.getState('restart').status === 'error', 'interrupted persisted stream must stop Thinking after restart');
		assert.match(manager.getState('restart').error ?? '', /interrupted/i);
		assert.equal(manager.getState('restart').activeStreamId, null);
		await restarted.request('/control/restart', { finish: true });
		assert.equal(await send('restart', 'Retry after restart'), true);
		await waitFor(() => manager.getState('restart').status === 'done', 'next prompt must work on the same client');
		assert.equal((await restarted.request('/state/restart')).model_calls, 1);
	});

	test(`${label}: server disconnect releases Thinking and an explicit connection restores the accepted turn`, { timeout: budget(30_000) }, async (t) => {
		const { server, manager, raw, send, network, errors } = await setup(t);
		await server.request('/seed/server-disconnect', {});
		assert.equal(await send('server-disconnect'), true);
		await waitFor(() => JSON.stringify(manager.getState('server-disconnect').messages).includes('Partial response.'), 'turn must be streaming');
		await server.request('/control/server-disconnect', { disconnect_clients: true });
		await waitFor(() => !raw.connected, 'server must disconnect the namespace');
		assert.equal(raw.active, false, 'Socket.IO does not retry a server namespace disconnect');
		await waitFor(() => manager.getState('server-disconnect').status === 'error', 'server disconnect must not leave Thinking forever', 1_000);
		assert.ok(errors.some((error) => error.terminal));
		assert.ok(manager.getState('server-disconnect').activeStreamId, 'retain the accepted stream for recovery, not resubmission');
		await server.request('/control/server-disconnect', { finish: true });
		await manager.connect(network.url);
		await waitFor(() => manager.getState('server-disconnect').status === 'done', 'explicit reconnect must restore missed completion');
		assert.equal(await send('server-disconnect', 'Next message'), true);
		await waitFor(() => manager.getState('server-disconnect').status === 'done', 'next message must work without reload');
		assert.equal((await server.request('/state/server-disconnect')).model_calls, 2);
	});

	test(`${label}: silent traffic loss is detected by native heartbeats and missed completion recovers`, { timeout: budget(90_000) }, async (t) => {
		// Exercise the actual production heartbeat deadline.
		const { server, manager, raw, send, network } = await setup(t);
		assert.equal(server.info.pingInterval, 25);
		assert.equal(server.info.pingTimeout, 20);
		await server.request('/seed/blackhole', {});
		assert.equal(await send('blackhole'), true);
		await waitFor(() => JSON.stringify(manager.getState('blackhole').messages).includes('Partial response.'), 'turn must start before silent loss');
		const disconnected: string[] = [];
		raw.on('disconnect', (reason) => disconnected.push(reason));
		network.blackhole();
		assert.equal(raw.connected, true, 'proxy must not close the socket');
		await server.request('/control/blackhole', { finish: true });
		await waitFor(async () => (await server.request('/state/blackhole')).snapshot?.status === 'done', 'Runtime must complete while the route is silent');
		await waitFor(() => disconnected.length > 0, 'native heartbeat must detect the silent path', 50_000);
		assert.ok(['ping timeout', 'transport close'].includes(disconnected[0]!));
		network.reconnect();
		// A retry handshake can start just before the route is restored. Let
		// its normal connection-attempt timeout run before the following retry.
		await waitFor(() => manager.getState('blackhole').status === 'done', 'rejoin must restore missed completion without reload', 30_000);
		assert.equal(await send('blackhole', 'After silent loss'), true);
		await waitFor(() => manager.getState('blackhole').status === 'done', 'next prompt must finish');
		assert.equal((await server.request('/state/blackhole')).model_calls, 2);
	});

	test(`${label}: Stop while offline does not cancel the next prompt after reconnect`, { timeout: budget(40_000) }, async (t) => {
		const { server, manager, raw, send, network } = await setup(t);
		await server.request('/seed/offline-stop', {});
		assert.equal(await send('offline-stop'), true);
		await waitFor(() => JSON.stringify(manager.getState('offline-stop').messages).includes('Partial response.'), 'turn must start before Stop');
		network.disconnect();
		await waitFor(() => !raw.connected, 'transport must disconnect');
		manager.cancel('offline-stop');
		assert.equal(manager.getState('offline-stop').status, 'idle', 'Stop must immediately release the client');
		assert.equal(manager.getState('offline-stop').activeStreamId, null);
		network.reconnect();
		await waitFor(async () => !(await server.request('/state/offline-stop')).active, 'buffered Stop must release Runtime');
		await server.request('/control/offline-stop', { finish: true });
		const accepted = await send('offline-stop', 'After offline Stop');
		assert.equal(accepted, true, manager.getState('offline-stop').error ?? undefined);
		// The count, before the status: a 'done' from the first turn can arrive late on reconnect, and
		// waitFor checks before it sleeps, so the status alone would pass this instant while only
		// one model call had happened. The second call is what proves the next prompt ran at all.
		await waitFor(async () => (await server.request('/state/offline-stop')).model_calls === 2, 'next prompt must reach the model, not be cancelled or stuck', budget(20_000));
		await waitFor(() => manager.getState('offline-stop').status === 'done', 'next prompt must finish');
		assert.equal((await server.request('/state/offline-stop')).model_calls, 2);
	});

	test(`${label}: offline Stop accepts the next prompt while its reconnect snapshot still looks busy`, { timeout: budget(40_000) }, async (t) => {
		const { server, manager, raw, send, network } = await setup(t);
		const chatId = 'offline-stop-busy';
		const socket = (manager as any).socket;
		const resumeStream = socket.resumeStream.bind(socket);
		let snapshotReady = false;
		let releaseSnapshot!: () => void;
		const snapshotGate = new Promise<void>((resolve) => { releaseSnapshot = resolve; });
		t.after(() => releaseSnapshot());
		t.mock.method(socket, 'resumeStream', async (...args: unknown[]) => {
			const snapshot = await resumeStream(...args);
			snapshotReady = true;
			await snapshotGate;
			return snapshot;
		});
		await server.request(`/seed/${chatId}`, {});
		await server.request(`/control/${chatId}`, { hold_stop: true, drop_terminal_events: true });
		assert.equal(await send(chatId), true);
		await waitFor(() => JSON.stringify(manager.getState(chatId).messages).includes('Partial response.'), 'turn must start before Stop');
		network.disconnect();
		await waitFor(() => !raw.connected, 'transport must disconnect');
		manager.cancel(chatId);
		network.reconnect();
		await manager.connect(network.url);
		const reopening = manager.openChat(chatId);
		await waitFor(() => snapshotReady, 'rejoin must capture the running turn before the buffered Stop finishes');
		// A resume ACK can describe the old turn even though Stop has finished
		// by the time the client processes it. Exercise that ordering explicitly.
		await server.request(`/control/${chatId}`, { release_stop: true });
		await waitFor(async () => !(await server.request(`/state/${chatId}`)).active, 'buffered Stop must release Runtime');
		await waitFor(async () => (await server.request(`/state/${chatId}`)).dropped_terminal_events > 0,
			'the terminal event must be lost before processing the older snapshot');
		await server.request(`/control/${chatId}`, { finish: true, drop_terminal_events: false });
		releaseSnapshot();
		await reopening;
		assert.equal(manager.getState(chatId).status, 'streaming');
		assert.equal(await send(chatId, 'After offline Stop'), true, manager.getState(chatId).error ?? undefined);
		await waitFor(() => manager.getState(chatId).status === 'done', 'queued prompt must complete');
		const state = await server.request(`/state/${chatId}`);
		assert.equal(state.model_calls, 2, 'the next prompt must execute exactly once');
		assert.equal(state.history.filter((line: { ui?: { submission_id?: string } }) => line.ui?.submission_id).length, 2);
		assert.equal(state.history.filter((line: { ui?: { queue_id?: string } }) => line.ui?.queue_id).length, 1,
			'the follow-up must use the real durable queue');
	});

	test(`${label}: Stop during workspace admission keeps earlier queued work paused until Resume`, { timeout: budget(60_000) }, async (t) => {
		const { server, manager, raw, send } = await setup(t);
		const chatId = 'stop-during-admission';
		await server.request(`/seed/${chatId}`, {});
		assert.equal(await send(chatId), true);
		await waitFor(() => JSON.stringify(manager.getState(chatId).messages).includes('Partial response.'), 'first turn must be running');
		await server.request(`/control/${chatId}`, { hold_admission: true });
		// Admission stays held until after Stop, so this ack waits out the whole hold.
		const queued = raw.timeout(budget(30_000)).emitWithAck('prompt', {
			chat_id: chatId, prompt: 'Sent before Stop', enqueue: true, submission_id: 'sub_before_stop_admission_0001',
		});
		// It is awaited after Stop; a rejection before then still fails there, not as unhandled.
		queued.catch(() => {});
		await waitFor(async () => (await server.request(`/state/${chatId}`)).admission_waiting, 'queued prompt must reach workspace validation');
		manager.cancel(chatId);
		await waitFor(async () => {
			const state = await server.request(`/state/${chatId}`);
			return state.queue_held && !state.active;
		}, 'Stop must pause the queue and finish the current turn');
		await server.request(`/control/${chatId}`, { release_admission: true });
		const ack = await queued;
		assert.equal(ack.accepted, true);
		assert.equal(ack.disposition, 'queued');
		const stopped = await server.request(`/state/${chatId}`);
		assert.equal(stopped.queue_held, true, 'a prompt sent before Stop must not release its pause');
		assert.equal(stopped.model_calls, 1, 'queued work must wait for the user to resume');
		assert.deepEqual(stopped.queued_prompts.map((item: { prompt: string }) => item.prompt), ['Sent before Stop']);
		await server.request(`/control/${chatId}`, { finish: true });
		await raw.timeout(budget(10_000)).emitWithAck('resume_prompt_queue', { chat_id: chatId });
		await waitFor(async () => {
			const state = await server.request(`/state/${chatId}`);
			return state.model_calls === 2 && !state.active && state.queued_prompts.length === 0;
		}, 'Resume must execute the preserved prompt exactly once');
	});

	for (const outcome of ['cancel', 'upstream-error'] as const) {
		test(`${label}: real Runtime ${outcome} clears Thinking and permits a subsequent turn`, { timeout: budget(40_000) }, async (t) => {
			const { server, manager, send } = await setup(t);
			await server.request(`/seed/${outcome}`, {});
			assert.equal(await send(outcome), true);
			await waitFor(() => JSON.stringify(manager.getState(outcome).messages).includes('Partial response.'), 'turn must start before termination');
			if (outcome === 'cancel') manager.cancel(outcome);
			else await server.request(`/control/${outcome}`, { fail: true });
			await waitFor(async () => !(await server.request(`/state/${outcome}`)).active, 'Runtime must release its active turn');
			assert.ok(['done', 'error', 'idle'].includes(manager.getState(outcome).status));
			assert.equal(manager.getState(outcome).activeStreamId, null);
			await server.request(`/control/${outcome}`, { finish: true });
			assert.equal(await send(outcome, 'Subsequent turn'), true);
			await waitFor(() => manager.getState(outcome).status === 'done', 'subsequent turn must finish without reload');
		});
	}
}
