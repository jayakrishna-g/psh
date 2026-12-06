#!/usr/bin/env node

import process from 'node:process';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

import React from 'react';
import { render } from 'ink';

import { parseEntryCommand } from './cli-command.js';
import { requireAuthenticated } from './auth-guard.js';
import { runHeadlessCommand } from './headless.js';
import { LoginApp } from './login-app.js';
import { bootstrapRuntime } from './bootstrap.js';
import { runRuntimeCommand } from './runtime-command.js';
import { openWorkspaceInDesktop, workspaceProtocolScheme } from './desktop-open.js';
import { SimpleChatApp } from './simple-chat.js';
import { runUpdate, notifyIfUpdateAvailable, writeStartupFailureHint, isSourceTreeRun } from './update.js';
import { configureRuntimeClientIdentity, variant } from 'cairnly-runtime-bindings/node';

const require = createRequire(import.meta.url);
const cliVersion = (() => {
	// Bundled mode (app-packaged Resources/cli): no package.json sits next to
	// the entry, so require('../package.json') fails and CAIRNLY_APP_VERSION —
	// baked by build.mjs --standalone — carries the app-pinned version.
	if (process.env.CAIRNLY_BUNDLED_CLI === '1' && process.env.CAIRNLY_APP_VERSION) {
		return String(process.env.CAIRNLY_APP_VERSION);
	}
	try {
		return String(require('../package.json').version || '0.1.0');
	} catch {
		return process.env.CAIRNLY_CLIENT_VERSION || '0.1.0';
	}
})();

configureRuntimeClientIdentity({ name: 'cli', version: cliVersion, variant: variant.variant });

async function main(): Promise<void> {
	const command = parseEntryCommand(process.argv.slice(2));

	if (command.kind === 'run') {
		await runHeadlessCommand(command.options);
		return;
	}

	if (command.kind === 'version') {
		process.stdout.write(`${cliVersion}\n`);
		return;
	}

	if (command.kind === 'open') {
		await openWorkspaceInDesktop(command.path, {
			scheme: workspaceProtocolScheme(variant.appId),
		});
		return;
	}

	if (command.kind === 'runtime') {
		const exitCode = await runRuntimeCommand(command.options);
		if (exitCode !== 0) {
			process.exit(exitCode);
		}
		return;
	}

	// Upgrading this CLI must not require a working runtime: the usual reason
	// to run this command is that the current CLI cannot start one.
	if (command.kind === 'update') {
		await runUpdate('');
		return;
	}

	const runtimeBootstrap = await bootstrapRuntime();

	// Failure path only: a CLI left behind by a Cairnly app upgrade cannot start
	// the newer runtime, and its own error text does not say how to fix that.
	writeStartupFailureHint(runtimeBootstrap.runtimeError, process.stderr, {
		cliVersion,
		bundled: process.env.CAIRNLY_BUNDLED_CLI === '1',
		packageName: variant.cliPackageName,
		registry:
			process.env.CAIRNLY_NPM_REGISTRY_URL
			?? process.env.NPM_REGISTRY_URL
			?? 'https://registry.npmjs.org/',
		devSourceRun: isSourceTreeRun(fileURLToPath(new URL('.', import.meta.url))),
	});

	if (command.kind === 'chat' && runtimeBootstrap.runtimeUrl) {
		if (!await requireAuthenticated(runtimeBootstrap.runtimeUrl)) {
			process.exit(1);
		}
	}

	// Show update notification if available (non-blocking)
	if (runtimeBootstrap.runtimeUrl) {
		void notifyIfUpdateAvailable(runtimeBootstrap.runtimeUrl);
	}

	if (command.kind === 'login') {
		render(
			<LoginApp
				runtimeUrl={runtimeBootstrap.runtimeUrl}
				runtimeError={runtimeBootstrap.runtimeError}
			/>,
		);
		return;
	}

	render(
		<SimpleChatApp
			runtimeUrl={runtimeBootstrap.runtimeUrl}
			runtimeError={runtimeBootstrap.runtimeError}
			chatId={command.chatId}
		/>,
	);
}

void main().catch((error) => {
	process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
	process.exit(1);
});
