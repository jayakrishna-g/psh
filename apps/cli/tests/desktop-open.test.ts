import assert from 'node:assert/strict';
import { mkdtemp, realpath, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import process from 'node:process';
import test from 'node:test';

import { runExternalUrlLauncher } from '../src/api.js';
import {
	buildWorkspaceDeepLink,
	openWorkspaceInDesktop,
	resolveWorkspaceDirectory,
	workspaceProtocolScheme,
} from '../src/desktop-open.js';

test('external URL launcher reports the launched process exit status', async () => {
	assert.equal(
		await runExternalUrlLauncher(process.execPath, ['-e', 'process.exit(0)']),
		true,
	);
	assert.equal(
		await runExternalUrlLauncher(process.execPath, ['-e', 'process.exit(7)']),
		false,
	);
	assert.equal(
		await runExternalUrlLauncher(join(tmpdir(), 'missing-cairnly-url-launcher'), []),
		false,
	);
});

test('desktop workspace URL uses the variant desktop app id', () => {
	const scheme = workspaceProtocolScheme('com.cairnly.beta');
	const url = buildWorkspaceDeepLink(scheme, '/tmp/My Workspace');

	assert.equal(scheme, 'com.cairnly.beta.desktop');
	assert.equal(new URL(url).searchParams.get('path'), '/tmp/My Workspace');
});

test('openWorkspaceInDesktop resolves a relative folder before launching', async () => {
	const parent = await mkdtemp(join(tmpdir(), 'cairnly-cli-open-'));
	const canonicalParent = await realpath(parent);
	let openedUrl = '';

	const openedPath = await openWorkspaceInDesktop('.', {
		scheme: workspaceProtocolScheme('com.cairnly'),
		workingDirectory: parent,
		openUrl: async (url) => {
			openedUrl = url;
			return true;
		},
	});

	assert.equal(openedPath, canonicalParent);
	assert.equal(new URL(openedUrl).searchParams.get('path'), canonicalParent);
});

test('desktop open rejects files and reports launcher failures', async () => {
	const parent = await mkdtemp(join(tmpdir(), 'cairnly-cli-open-'));
	const file = join(parent, 'file.txt');
	await writeFile(file, 'test');

	await assert.rejects(resolveWorkspaceDirectory(file), /not a directory/);
	await assert.rejects(
		openWorkspaceInDesktop(parent, {
			scheme: workspaceProtocolScheme('com.cairnly'),
			openUrl: async () => false,
		}),
		/Could not launch the Cairnly desktop app/,
	);
});
