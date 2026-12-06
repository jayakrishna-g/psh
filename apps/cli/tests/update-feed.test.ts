import test from 'node:test';
import assert from 'node:assert/strict';

import {
	distTagForChannel,
	performDistTagUpdate,
} from '../src/update.js';

const CURRENT = '26.1022.15';

// ---------------------------------------------------------------------------
// Which tag a channel follows
// ---------------------------------------------------------------------------

test('the stable channel follows the stable tag, not latest', () => {
	// `latest` is the release pipeline's own pointer; Admin moves `stable` on
	// desktop activation. Installing `@latest` would ignore the activation.
	assert.equal(distTagForChannel('latest'), 'stable');
	assert.equal(distTagForChannel('stable'), 'stable');
});

test('beta and nightly follow their own tags', () => {
	assert.equal(distTagForChannel('beta'), 'beta');
	assert.equal(distTagForChannel('nightly'), 'nightly');
});

// ---------------------------------------------------------------------------
// Installing by tag
// ---------------------------------------------------------------------------
// The registry tag is the single source of truth: Admin sets it from the
// activated desktop build. The CLI installs that tag instead of pinning a
// version, so it can never ask for a version the registry does not publish.

test('installs by the channel dist-tag instead of a pinned version', async () => {
	const calls: string[][] = [];

	const performed = await performDistTagUpdate(
		{ cliVersion: CURRENT, bundled: false, packageName: 'cairnly-cli', registry: 'https://reg.example/' },
		'stable',
		{ run: async (args) => { calls.push(args); return 0; } },
	);

	assert.equal(performed, true);
	assert.deepEqual(calls[0], [
		'install', '-g', 'cairnly-cli@stable', '--registry', 'https://reg.example/',
	]);
});

test('a later activation needs no CLI change — the same tag resolves to a new version', async () => {
	// Activation moves the tag, so the command is identical across releases.
	const calls: string[][] = [];

	await performDistTagUpdate(
		{ cliVersion: '26.1001.0', bundled: false, packageName: 'cairnly-cli', registry: 'https://reg.example/' },
		'stable',
		{ run: async (args) => { calls.push(args); return 0; } },
	);
	await performDistTagUpdate(
		{ cliVersion: '26.1019.6', bundled: false, packageName: 'cairnly-cli', registry: 'https://reg.example/' },
		'stable',
		{ run: async (args) => { calls.push(args); return 0; } },
	);

	assert.deepEqual(calls[0], calls[1]);
});

test('a bundled CLI is app-owned and never npm-installed', async () => {
	const calls: string[][] = [];

	await assert.rejects(
		() => performDistTagUpdate(
			{ cliVersion: CURRENT, bundled: true, packageName: 'cairnly-cli', registry: 'https://reg.example/' },
			'stable',
			{ run: async (args) => { calls.push(args); return 0; } },
		),
		/Cairnly app/i,
	);
	assert.deepEqual(calls, []);
});

test('a source-tree run never installs globally', async () => {
	const calls: string[][] = [];

	await assert.rejects(
		() => performDistTagUpdate(
			{
				cliVersion: CURRENT,
				bundled: false,
				packageName: 'cairnly-cli',
				registry: 'https://reg.example/',
				devSourceRun: true,
			},
			'stable',
			{ run: async (args) => { calls.push(args); return 0; } },
		),
		/source tree/i,
	);
	assert.deepEqual(calls, []);
});

test('a failed tag install fails loudly, naming the package and tag', async () => {
	let error: Error | null = null;

	try {
		await performDistTagUpdate(
			{ cliVersion: CURRENT, bundled: false, packageName: 'cairnly-cli', registry: 'https://reg.example/' },
			'stable',
			{ run: async () => 1 },
		);
	} catch (thrown) {
		error = thrown as Error;
	}

	assert.match(error?.message ?? '', /cairnly-cli@stable/);
	assert.match(error?.message ?? '', /failed/i);
});
