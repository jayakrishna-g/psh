import process from 'node:process';

import {
	serializeRuntimeStatusJson,
	type RuntimeBootstrapEvent,
	type RuntimeCliAdapter,
} from 'cairnly-runtime-bindings/node';

import type { RuntimeCommandOptions } from './cli-command.js';
import { createBootProgress, type BootProgressSink } from './boot-progress.js';
import { createRuntimeCliAdapter } from './runtime.js';

type AdapterFactory = (
	scopeUserId?: string,
	deps?: { onProgress?: (event: RuntimeBootstrapEvent) => void },
) => Promise<RuntimeCliAdapter>;

type RuntimeCommandDependencies = {
	adapter?: RuntimeCliAdapter;
	createAdapter?: AdapterFactory;
	/** Progress listener for the subcommands that can trigger setup. */
	onProgress?: (event: RuntimeBootstrapEvent) => void;
	/** Where the live progress line goes; defaults to stderr. */
	progressSink?: BootProgressSink;
	stdout?: (chunk: string) => void;
	stderr?: (chunk: string) => void;
};

function writeIfPresent(writer: (chunk: string) => void, chunk: string): void {
	if (chunk) {
		writer(chunk);
	}
}

/**
 * Run a daemon command that may have to install the runtime first.
 *
 * `start` and `restart` go through the same first-launch setup as `cairnly chat`,
 * so they report the slow phases; without this the command appears to hang for
 * minutes. `status` and `stop` never install anything and stay silent.
 */
async function runWithProgress(
	build: (onProgress: (event: RuntimeBootstrapEvent) => void) => Promise<RuntimeCliAdapter>,
	dependencies: RuntimeCommandDependencies,
): Promise<RuntimeCliAdapter> {
	const progress = createBootProgress(dependencies.progressSink);
	try {
		return await build((event) => {
			progress.onEvent(event);
			dependencies.onProgress?.(event);
		});
	} finally {
		progress.finish();
	}
}

export async function runRuntimeCommand(
	options: RuntimeCommandOptions,
	dependencies: RuntimeCommandDependencies = {},
): Promise<number> {
	const stdout = dependencies.stdout ?? ((chunk: string) => process.stdout.write(chunk));
	const stderr = dependencies.stderr ?? ((chunk: string) => process.stderr.write(chunk));
	const createAdapter: AdapterFactory = dependencies.createAdapter ?? createRuntimeCliAdapter;

	if (options.subcommand === 'status') {
		const adapter = dependencies.adapter ?? await createAdapter(options.userId ?? undefined);
		const status = await adapter.status();
		const payload = serializeRuntimeStatusJson(status);
		stdout(`${JSON.stringify(payload, null, options.json ? undefined : 2)}\n`);
		return 0;
	}

	if (options.subcommand === 'start') {
		await runWithProgress(
			async (onProgress) => {
				const adapter = dependencies.adapter
					?? await createAdapter(options.userId ?? undefined, { onProgress });
				await adapter.ensureReady();
				return adapter;
			},
			dependencies,
		);
		return 0;
	}

	if (options.subcommand === 'restart') {
		await runWithProgress(
			async (onProgress) => {
				const adapter = dependencies.adapter
					?? await createAdapter(options.userId ?? undefined, { onProgress });
				await adapter.restart();
				return adapter;
			},
			dependencies,
		);
		return 0;
	}

	if (options.subcommand === 'stop') {
		const adapter = dependencies.adapter ?? await createAdapter(options.userId ?? undefined);
		await adapter.stop();
		return 0;
	}

	const adapter = dependencies.adapter ?? await createAdapter(options.userId ?? undefined);
	const result = await adapter.invoke([options.subcommand]);
	writeIfPresent(stdout, result.stdout);
	writeIfPresent(stderr, result.stderr);
	if (result.error) {
		throw result.error;
	}
	return result.status ?? 1;
}
