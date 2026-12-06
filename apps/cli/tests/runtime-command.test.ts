import test from 'node:test';
import assert from 'node:assert/strict';

import type { RuntimeCliAdapter } from 'cairnly-runtime-bindings/node';

import { runRuntimeCommand } from '../src/runtime-command.js';

function createAdapter(overrides: Partial<RuntimeCliAdapter> = {}): RuntimeCliAdapter {
	return {
		status: async () => ({
			running: true,
			pid: 4242,
			port: 6110,
			lockPath: '/tmp/runtime.lock',
			version: '0.4.0',
			authToken: null,
			healthy: true,
		}),
		ensureReady: async () => 'http://127.0.0.1:6110',
		freshInstallAndStart: async () => 'http://127.0.0.1:6110',
		restart: async () => 'http://127.0.0.1:6110',
		stop: async () => {},
		authToken: () => null,
		invoke: async () => ({
			status: 0,
			stdout: '',
			stderr: '',
		}),
		commandInfo: () => ({
			mode: 'packaged',
			command: 'cairnly-local-runtime',
			argsPrefix: [],
			cwd: undefined,
			scopeUserId: undefined,
		}),
		...overrides,
	};
}

test('runRuntimeCommand renders runtime status in CLI-compatible JSON shape', async () => {
	const chunks: string[] = [];
	const exitCode = await runRuntimeCommand(
		{
			subcommand: 'status',
			userId: 'scoped-user',
			json: true,
		},
		{
			adapter: createAdapter(),
			stdout: (chunk) => chunks.push(chunk),
		},
	);

	assert.equal(exitCode, 0);
	assert.equal(chunks.join(''), '{"running":true,"pid":4242,"port":6110,"lock_path":"/tmp/runtime.lock","version":"0.4.0","healthy":true}\n');
});

// `cairnly runtime start` triggers the same first-launch install as `cairnly chat`, so
// it must report progress too — otherwise that path stays silent for minutes.
test('runtime start hands the progress listener to the adapter factory', async () => {
	let passed: { onProgress?: (event: unknown) => void } | undefined;
	const seen: string[] = [];

	await runRuntimeCommand(
		{ subcommand: 'start', userId: null, json: false },
		{
			createAdapter: (async (_scopeUserId: string | undefined, deps: { onProgress?: (event: unknown) => void }) => {
				passed = deps;
				return createAdapter();
			}) as unknown as NonNullable<Parameters<typeof runRuntimeCommand>[1]>['createAdapter'],
			onProgress: (event) => seen.push(event.phase),
		},
	);

	assert.equal(typeof passed?.onProgress, 'function', 'the listener reaches the real adapter build');
	passed!.onProgress!({ phase: 'warming_packaged_runtime' });
	assert.deepEqual(seen, ['warming_packaged_runtime']);
});

test('runtime status never reports progress — it starts nothing', async () => {
	let called = false;

	await runRuntimeCommand(
		{ subcommand: 'status', userId: null, json: true },
		{
			createAdapter: (async () => {
				// status may lazily build an adapter, but never a progress one.
				called = true;
				return createAdapter();
			}) as unknown as NonNullable<Parameters<typeof runRuntimeCommand>[1]>['createAdapter'],
			onProgress: () => {},
			adapter: createAdapter(),
			stdout: () => undefined,
		},
	);

	assert.equal(called, false, 'an injected adapter is used as-is');
});
