import test from 'node:test';
import assert from 'node:assert/strict';
import process from 'node:process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

import { bundledCliRuntimeResourceRoot, createRuntimeCliAdapter } from '../src/runtime.js';
import type { RuntimeCliAdapterDeps } from '../src/runtime.js';
import { bootstrapRuntime } from '../src/bootstrap.js';
import type { BootProgressSink } from '../src/boot-progress.js';
import type { RuntimeCliAdapter } from 'cairnly-runtime-bindings/node';

// The seam's own parameter/return types, taken from the deps contract so this
// fixture cannot drift from what runtime.ts actually calls.
type BootstrapOptionsFn = NonNullable<RuntimeCliAdapterDeps['runtimeBootstrapOptions']>;

// The version the npm branch reports as requiredRuntimeVersion — the CLI's own
// package.json version, read the same way the source does.
const CLI_PACKAGE_VERSION = JSON.parse(readFileSync(join(import.meta.dirname, '..', 'package.json'), 'utf8')).version;

// Fixture manifest for staged runtime-bin layouts. Detection only checks the
// file's presence, so the version is arbitrary — deliberately NOT a real
// release version so these tests can never break or pass because of a
// particular version string.
const FIXTURE_MANIFEST = JSON.stringify({ schemaVersion: 1, runtimeVersion: '0.0.0-test' });

test('createRuntimeCliAdapter uses repo-source runtime mode from the CLI source tree', async () => {
	const info = (await createRuntimeCliAdapter()).commandInfo();

	assert.equal(info.mode, 'dev-source');
	assert.equal(info.command, 'uv');
	assert.deepEqual(info.argsPrefix, ['run', 'python', '-m', 'local_runtime']);
	assert.match(info.cwd ?? '', /apps\/runtime$/);
});

test('createRuntimeCliAdapter attaches to CAIRNLY_RUNTIME_URL when provided', async () => {
	const previous = process.env.CAIRNLY_RUNTIME_URL;
	process.env.CAIRNLY_RUNTIME_URL = ' http://127.0.0.1:54321/ ';

	try {
		const info = (await createRuntimeCliAdapter()).commandInfo();

		assert.equal(info.mode, 'packaged');
		assert.equal(info.command, 'attached:http://127.0.0.1:54321');
		assert.deepEqual(info.argsPrefix, []);
	} finally {
		if (previous === undefined) {
			delete process.env.CAIRNLY_RUNTIME_URL;
		} else {
			process.env.CAIRNLY_RUNTIME_URL = previous;
		}
	}
});

function withBundledCliEnv(stagedResources: string | null, fn: () => void): void {	const previousBundled = process.env.CAIRNLY_BUNDLED_CLI;
	// Non-dev-source run: the test runs from src/, so point the module dir at
	// a staged Resources/cli layout by faking the bundled marker + entry dir.
	process.env.CAIRNLY_BUNDLED_CLI = '1';
	process.env.CAIRNLY_TEST_CLI_ENTRY_DIR = stagedResources
		? join(stagedResources, 'cli')
		: '';
	try {
		fn();
	} finally {
		if (previousBundled === undefined) {
			delete process.env.CAIRNLY_BUNDLED_CLI;
		} else {
			process.env.CAIRNLY_BUNDLED_CLI = previousBundled;
		}
		delete process.env.CAIRNLY_TEST_CLI_ENTRY_DIR;
	}
}

test('bundledCliRuntimeResourceRoot finds sibling runtime-bin next to the staged CLI entry', () => {
	const resources = mkdtempSync(join(tmpdir(), 'cairnly-cli-resources-'));
	try {
		mkdirSync(join(resources, 'cli'), { recursive: true });
		mkdirSync(join(resources, 'runtime-bin', 'darwin-arm64'), { recursive: true });
		writeFileSync(join(resources, 'runtime-bin', 'manifest.json'), FIXTURE_MANIFEST);

		withBundledCliEnv(resources, () => {
			const root = bundledCliRuntimeResourceRoot();
			assert.equal(root, resources);
		});
	} finally {
		rmSync(resources, { recursive: true, force: true });
	}
});

test('bundledCliRuntimeResourceRoot returns null without a sibling runtime-bin', () => {
	const resources = mkdtempSync(join(tmpdir(), 'cairnly-cli-resources-'));
	try {
		mkdirSync(join(resources, 'cli'), { recursive: true });

		withBundledCliEnv(resources, () => {
			assert.equal(bundledCliRuntimeResourceRoot(), null);
		});
	} finally {
		rmSync(resources, { recursive: true, force: true });
	}
});

test('bundledCliRuntimeResourceRoot returns null when not bundled', () => {
	const resources = mkdtempSync(join(tmpdir(), 'cairnly-cli-resources-'));
	try {
		mkdirSync(join(resources, 'cli'), { recursive: true });
		mkdirSync(join(resources, 'runtime-bin'), { recursive: true });
		writeFileSync(join(resources, 'runtime-bin', 'manifest.json'), FIXTURE_MANIFEST);

		withBundledCliEnv(resources, () => {
			delete process.env.CAIRNLY_BUNDLED_CLI;
			assert.equal(bundledCliRuntimeResourceRoot(), null);
		});
	} finally {
		rmSync(resources, { recursive: true, force: true });
	}
});

// ── npm installs: the manifest-only launcher download flow ──────────────────
// An `npm install cairnly-cli` ships runtime-bin/manifest.json (launcher URLs) but
// no launcher bytes. The CLI must download the platform launcher from the
// manifest into the shared runtime cache and run the packaged flow — not fall
// back to a uv/PyPI wheel install, because a CLI-only release (the cli-npm-release
// step) never publishes cairnly-local-runtime wheels to PyPI.

function npmDeps(calls: Array<[string, unknown]>, overrides: Partial<RuntimeCliAdapterDeps> = {}): RuntimeCliAdapterDeps {
	return {
		isDevelopmentSourceRun: () => false,
		bundledResourceRoot: () => null,
		ensurePackagedRuntimeBinaryResourceRoot: async (options: unknown) => {
			calls.push(['ensure-packaged', options]);
			return '/cache/runtime-bin-root';
		},
		runtimeBootstrapOptions: ((options: Parameters<BootstrapOptionsFn>[0]) => {
			calls.push(['bootstrap-options', options]);
			return { __marker: 'bootstrap-options' } as unknown as ReturnType<BootstrapOptionsFn>;
		}) satisfies BootstrapOptionsFn,
		createLocalRuntimeCliAdapter: ((options?: Parameters<NonNullable<RuntimeCliAdapterDeps['createLocalRuntimeCliAdapter']>>[0]) => {
			calls.push(['adapter', options]);
			return { commandInfo: () => ({ mode: 'packaged', command: 'stub-runtime', argsPrefix: [] }) } as unknown as RuntimeCliAdapter;
		}) as unknown as RuntimeCliAdapterDeps['createLocalRuntimeCliAdapter'],
		...overrides,
	};
}

function optionsOf(calls: Array<[string, unknown]>, name: string): Record<string, unknown> {
	return calls.find(([stage]) => stage === name)?.[1] as Record<string, unknown>;
}

test('npm installs download the manifest-only launcher and adopt the packaged flow', async () => {
	const calls: Array<[string, unknown]> = [];
	await createRuntimeCliAdapter('ou_test', npmDeps(calls));

	// The download runs first, with the CLI identity and required version.
	const ensureOptions = optionsOf(calls, 'ensure-packaged');
	assert.equal(ensureOptions.clientName, 'cli');
	assert.equal(ensureOptions.clientVersion, CLI_PACKAGE_VERSION);
	assert.equal(ensureOptions.requiredRuntimeVersion, CLI_PACKAGE_VERSION);
	assert.equal(ensureOptions.scopeUserId, 'ou_test');
	// The download itself is gated on the packaged flag — without it the
	// function returns null before ever consulting the manifest, and startup
	// silently falls back to the uv/PyPI wheel path that CLI-only releases
	// cannot satisfy.
	assert.equal(ensureOptions.packagedRuntimeRequired, true);

	// The staged cache becomes the packaged resource root, and the packaged
	// runtime is mandatory — no uv/PyPI fallback for the downloaded launcher.
	const bootstrapOptions = optionsOf(calls, 'bootstrap-options');
	assert.equal(bootstrapOptions.runtimeBinaryResourceRoot, '/cache/runtime-bin-root');
	assert.equal(bootstrapOptions.packagedRuntimeRequired, true);
	assert.equal(bootstrapOptions.clientName, 'cli');

	// The adapter is built from the bootstrap-transformed options.
	assert.deepEqual(optionsOf(calls, 'adapter'), { __marker: 'bootstrap-options' });
});

test('npm installs without a downloadable manifest keep the legacy uv fallback', async () => {
	const calls: Array<[string, unknown]> = [];
	await createRuntimeCliAdapter(undefined, npmDeps(calls, {
		ensurePackagedRuntimeBinaryResourceRoot: async (options: unknown) => {
			calls.push(['ensure-packaged', options]);
			return null;
		},
	}));

	assert.equal(ensureCalled(calls), 1);
	const bootstrapOptions = optionsOf(calls, 'bootstrap-options');
	assert.equal(bootstrapOptions.packagedRuntimeRequired, undefined);
	assert.equal(bootstrapOptions.runtimeBinaryResourceRoot, undefined);
});

function ensureCalled(calls: Array<[string, unknown]>): number {
	return calls.filter(([stage]) => stage === 'ensure-packaged').length;
}

test('bundled installs use the Resources root directly and never download', async () => {
	const calls: Array<[string, unknown]> = [];
	await createRuntimeCliAdapter(undefined, npmDeps(calls, {
		bundledResourceRoot: () => '/staged/resources',
	}));

	assert.equal(ensureCalled(calls), 0);
	const bootstrapOptions = optionsOf(calls, 'bootstrap-options');
	assert.equal(bootstrapOptions.runtimeBinaryResourceRoot, '/staged/resources');
	assert.equal(bootstrapOptions.packagedRuntimeRequired, true);
});

test('dev-source runs never touch the packaged download flow', async () => {
	const calls: Array<[string, unknown]> = [];
	await createRuntimeCliAdapter(undefined, npmDeps(calls, {
		isDevelopmentSourceRun: () => true,
	}));

	assert.equal(ensureCalled(calls), 0);
	const adapterOptions = optionsOf(calls, 'adapter') as Record<string, unknown>;
	assert.equal(adapterOptions.devSourceRun, true);
	assert.match(String(adapterOptions.repoRuntimeDir), /runtime$/);
});

// ── Startup progress wiring ─────────────────────────────────────────────────
// The CLI has to hear about install phases, otherwise a multi-minute first
// launch is silent. These drive the real bootstrap path with a stub adapter
// that reports events, and assert what the user's terminal receives.

function adapterStub(overrides: Partial<RuntimeCliAdapter> = {}): RuntimeCliAdapter {
	return {
		status: async () => ({ running: false, pid: null, port: null, lockPath: null, version: null, authToken: null, healthy: false }),
		ensureReady: async () => 'http://127.0.0.1:1234',
		freshInstallAndStart: async () => 'http://127.0.0.1:1234',
		restart: async () => 'http://127.0.0.1:1234',
		stop: async () => {},
		authToken: () => null,
		invoke: async () => ({ status: 0, stdout: '', stderr: '' }),
		commandInfo: () => ({ mode: 'packaged', command: 'stub-runtime', argsPrefix: [] }),
		...overrides,
	};
}

// A stub adapter that emits bootstrap events the way the real one does while
// the runtime starts, so the test exercises the sink end to end. It emits via
// the options it was *built with* — exactly what the real adapter holds.
function emittingAdapter(events: Array<Record<string, unknown>>, overrides: Partial<RuntimeCliAdapter> = {}): RuntimeCliAdapter {
	return adapterStub({
		ensureReady: async () => {
			for (const event of events) lastBootstrapOptions?.onBootstrapEvent?.(event as never);
			return 'http://127.0.0.1:1234';
		},
		...overrides,
	});
}

// The bootstrap options the adapter factory received — i.e. the transformed
// output of runtimeBootstrapOptions, which is what the adapter would hold.
let lastBootstrapOptions: Record<string, unknown> & {
	onBootstrapEvent?: (event: unknown) => void;
} | undefined;

function progressDeps(adapter: RuntimeCliAdapter): RuntimeCliAdapterDeps {
	return {
		isDevelopmentSourceRun: () => false,
		bundledResourceRoot: () => '/staged/resources',
		createLocalRuntimeCliAdapter: ((options?: unknown) => {
			lastBootstrapOptions = options as typeof lastBootstrapOptions;
			return adapter;
		}) as unknown as RuntimeCliAdapterDeps['createLocalRuntimeCliAdapter'],
	};
}

function chunks(): { sink: BootProgressSink; text: () => string } {
	const written: string[] = [];
	return {
		sink: { isTTY: false, write: (chunk) => written.push(chunk) },
		text: () => written.join(''),
	};
}

test('a warm start writes nothing to the terminal', async () => {
	lastBootstrapOptions = undefined;
	const output = chunks();

	const result = await bootstrapRuntime(progressDeps(emittingAdapter([
		{ phase: 'configuring_runtime', message: 'x' },
		{ phase: 'runtime_ready', message: 'x' },
	])), output.sink);

	assert.equal(result.runtimeUrl, 'http://127.0.0.1:1234');
	assert.equal(output.text(), '');
});

test('a first-launch unpack reaches the terminal as readable progress', async () => {
	lastBootstrapOptions = undefined;
	const output = chunks();

	await bootstrapRuntime(progressDeps(emittingAdapter([
		{ phase: 'warming_packaged_runtime', message: 'raw', detail: { installDirExists: false } },
	])), output.sink);

	assert.match(output.text(), /First launch/);
	assert.doesNotMatch(output.text(), /warming_packaged_runtime/, 'never leaks the vendor phase id');
});

test('a launcher download reaches the terminal', async () => {
	lastBootstrapOptions = undefined;
	const output = chunks();

	await bootstrapRuntime(progressDeps(emittingAdapter([
		{ phase: 'installing_bootstrap', message: 'raw' },
	])), output.sink);

	assert.match(output.text(), /Downloading the Cairnly runtime/);
});

test('a successful start returns the runtime URL', async () => {
	lastBootstrapOptions = undefined;
	const result = await bootstrapRuntime(progressDeps(adapterStub()), chunks().sink);

	assert.equal(result.runtimeUrl, 'http://127.0.0.1:1234');
	assert.equal(result.runtimeError, null);
});

test('a failed start reports the error instead of throwing', async () => {
	lastBootstrapOptions = undefined;
	const result = await bootstrapRuntime(progressDeps(adapterStub({
		ensureReady: async () => {
			throw new Error('listen EADDRINUSE: address already in use');
		},
	})), chunks().sink);

	assert.equal(result.runtimeUrl, null);
	assert.match(result.runtimeError ?? '', /EADDRINUSE/);
});

test('a failed start still closes the live progress line', async () => {
	lastBootstrapOptions = undefined;
	const written: string[] = [];
	const sink: BootProgressSink = { isTTY: true, write: (chunk) => written.push(chunk) };

	await bootstrapRuntime(progressDeps(emittingAdapter(
		[{ phase: 'warming_packaged_runtime', message: 'raw', detail: { installDirExists: false } }],
		{
			ensureReady: async () => {
				lastBootstrapOptions?.onBootstrapEvent?.({
					phase: 'warming_packaged_runtime',
					message: 'raw',
					detail: { installDirExists: false },
				} as never);
				throw new Error('runtime exploded');
			},
		},
	)), sink);

	assert.match(written.join(''), /First launch/, 'the phase was reported');
	assert.equal(written[written.length - 1], '\r\u001b[K', 'the live line is erased even on failure');
});
