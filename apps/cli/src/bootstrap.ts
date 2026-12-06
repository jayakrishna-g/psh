import type { RuntimeBootstrapEvent } from 'cairnly-runtime-bindings/node';

import { createBootProgress, type BootProgressSink } from './boot-progress.js';
import { createRuntimeCliAdapter, ensureRuntimeReadyWithAuth, type RuntimeCliAdapterDeps } from './runtime.js';

export type RuntimeBootstrapResult = {
	runtimeUrl: string | null;
	runtimeError: string | null;
};

/**
 * Start (or attach to) the local runtime, reporting slow setup phases.
 *
 * Startup is the one part of the CLI that can legitimately take minutes: a
 * fresh machine downloads the runtime launcher and unpacks its Python
 * dependencies before anything renders. Without this, `cairnly` sits on a blank
 * terminal and looks hung, so every caller goes through here rather than
 * awaiting the adapter directly.
 *
 * Progress goes to stderr — stdout belongs to command output (a headless
 * `cairnly run --json` must stay parseable). A warm start reports nothing.
 */
export async function bootstrapRuntime(
	deps: RuntimeCliAdapterDeps = {},
	sink?: BootProgressSink,
): Promise<RuntimeBootstrapResult> {
	const progress = createBootProgress(sink);
	try {
		const adapter = await createRuntimeCliAdapter(undefined, {
			...deps,
			onProgress: (event: RuntimeBootstrapEvent) => progress.onEvent(event),
		});
		// Also adopts the daemon's bearer token, which every later HTTP call
		// needs — do not replace this with a bare ensureReady().
		const runtimeUrl = await ensureRuntimeReadyWithAuth(adapter);
		return { runtimeUrl, runtimeError: null };
	} catch (error) {
		return {
			runtimeUrl: null,
			runtimeError: error instanceof Error ? error.message : String(error),
		};
	} finally {
		// Also on failure: an erased line plus the caller's error message reads
		// correctly, whereas a lingering spinner would contradict it.
		progress.finish();
	}
}
