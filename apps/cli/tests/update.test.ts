import test from 'node:test';
import assert from 'node:assert/strict';

import {
	runtimeStartupFailureHint,
	runtimeFailureLooksVersionRelated,
	writeStartupFailureHint,
} from '../src/update.js';

const BASE = {
	cliVersion: '26.1022.15',
	bundled: false,
	packageName: 'cairnly-cli',
	registry: 'https://registry.npmjs.org/',
};

// The exact wording runtime-bindings emits when the manifest it resolved was
// built for a different runtime than this CLI pins.
const VERSION_MISMATCH =
	'Packaged runtime manifest is for runtime 26.1019.6, but 26.1022.15 is required';

test('a version-mismatch startup failure points at `cairnly update`, not an npm command', () => {
	const hint = runtimeStartupFailureHint({ ...BASE, runtimeError: VERSION_MISMATCH });
	const text = hint.join('\n');

	assert.match(text, /26\.1022\.15/, 'must state the installed CLI version');
	assert.match(text, /cairnly update/, 'must name the command that fixes this');
});

test('a version-mismatch failure is called out as a version problem', () => {
	const hint = runtimeStartupFailureHint({ ...BASE, runtimeError: VERSION_MISMATCH });

	assert.match(hint.join('\n'), /version/i);
	assert.equal(runtimeFailureLooksVersionRelated(VERSION_MISMATCH), true);
});

test('an unrelated startup failure still offers the update, without blaming versions', () => {
	const listenError = 'listen EADDRINUSE: address already in use 127.0.0.1:8765';
	const hint = runtimeStartupFailureHint({ ...BASE, runtimeError: listenError });
	const text = hint.join('\n');

	// The upgrade path is still worth surfacing, but we must not claim this
	// error was caused by a version mismatch.
	assert.match(text, /cairnly update/);
	assert.doesNotMatch(text, /version mismatch/i);
	assert.equal(runtimeFailureLooksVersionRelated(listenError), false);
});

test('recognises a canonical manifest download failure as version-related', () => {
	const error =
		'Canonical runtime manifest download failed: HTTP 404 Not Found '
		+ '(https://artifacts.example.com/cairnly/26.1022.15/runtime-bin/manifest.json)';

	assert.equal(runtimeFailureLooksVersionRelated(error), true);
});

test('bundled CLI points at the app update, never at npm', () => {
	const hint = runtimeStartupFailureHint({
		...BASE,
		bundled: true,
		runtimeError: VERSION_MISMATCH,
	});
	const text = hint.join('\n');

	assert.doesNotMatch(text, /npm install/, 'a bundled CLI must not be upgraded by npm');
	assert.match(text, /Cairnly app/i);
});

test('the hint never claims an update when the error is empty', () => {
	const hint = runtimeStartupFailureHint({ ...BASE, runtimeError: '   ' });

	assert.deepEqual(hint, []);
});

test('writeStartupFailureHint writes the hint to the supplied sink on failure', () => {
	const chunks: string[] = [];

	writeStartupFailureHint(VERSION_MISMATCH, { write: (chunk) => chunks.push(chunk) });

	const text = chunks.join('');
	// The writer reads the real CLI identity, so assert the shape rather than a
	// version literal that the working tree's package.json decides.
	assert.match(text, /This CLI is (bundled with the Cairnly app|version) /);
	assert.match(text, /cairnly update/);
	assert.match(text, /is older than the Cairnly app/);
});

test('writeStartupFailureHint stays silent on a healthy start', () => {
	const chunks: string[] = [];

	writeStartupFailureHint(null, { write: (chunk) => chunks.push(chunk) });

	assert.deepEqual(chunks, []);
});

test('a dev-source run gets no upgrade advice — its runtime comes from the repo, not a release', () => {
	const chunks: string[] = [];

	writeStartupFailureHint('--reload requires the dev variant.', { write: (c) => chunks.push(c) }, {
		cliVersion: '26.1022.15',
		bundled: false,
		packageName: 'cairnly-cli',
		registry: 'https://reg.example/',
		devSourceRun: true,
	});

	assert.deepEqual(chunks, []);
});


test('never tells the user to install an @latest CLI — latest is not the activated version', () => {
	// `npm install -g cairnly-cli@latest` follows the registry's `latest` tag, which
	// is a different thing from the activated release. `cairnly update` resolves the
	// feed, so it is the only command safe to hand a user.
	for (const runtimeError of [VERSION_MISMATCH, 'listen EADDRINUSE: address already in use']) {
		const text = runtimeStartupFailureHint({ ...BASE, runtimeError }).join('\n');

		assert.doesNotMatch(text, /npm install/, 'must not hand out a raw npm install');
		assert.doesNotMatch(text, /@latest/, 'must not pin advice to the latest dist-tag');
		assert.match(text, /cairnly update/);
	}
});
