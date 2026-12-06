/**
 * Startup progress for the CLI.
 *
 * A first `cairnly` launch on a fresh machine can spend minutes unpacking the
 * runtime and its Python dependency set with nothing on screen. This module
 * turns the runtime's bootstrap events into a short, plain-language progress
 * line so the terminal never looks hung.
 *
 * Two behaviours matter and are both deliberate:
 *
 * - Only genuinely slow phases report. Every packaged start probes the runtime
 *   with `--version`, so reporting each phase would put noise in front of users
 *   whose runtime is already installed. A warm start prints nothing at all.
 * - A TTY gets one live line rewritten in place; anything else (a pipe, a CI
 *   log) gets whole lines, because carriage returns corrupt captured output.
 */

import process from 'node:process';

import type { RuntimeBootstrapEvent } from 'cairnly-runtime-bindings/node';

export type BootProgressSink = {
	isTTY: boolean;
	write(chunk: string): void;
};

export type BootProgressOptions = {
	/** Clock, injectable so elapsed-time rendering is testable. */
	now?: () => number;
	/**
	 * Arrange for `tick` to run again later (the caller's timer). Returns a
	 * cancel function. Left unset in tests and for piped sinks.
	 */
	schedule?: (tick: () => void) => () => void;
	/** Minimum delay before a recurring tick; keeps the live line cheap. */
	tickMs?: number;
};

export type BootProgress = {
	onEvent(event: RuntimeBootstrapEvent): void;
	/** Erase the live line. Safe to call more than once. */
	finish(): void;
};

const CLEAR_LINE = '\r\u001b[K';
const DEFAULT_TICK_MS = 1_000;

/**
 * Copy for the phases that can actually take minutes. Everything else returns
 * null: a phase that takes milliseconds should not flash a line at the user.
 *
 * Wording is user-facing and says what is happening and why it is slow. It
 * never echoes the runtime's phase id, which is vendor vocabulary.
 */
export function bootProgressText(event: RuntimeBootstrapEvent): string | null {
	switch (event.phase) {
		case 'installing_bootstrap':
			return 'Downloading the Cairnly runtime… (one-time)';
		case 'installing_runtime':
			return 'Installing the Cairnly runtime… (one-time)';
		case 'warming_packaged_runtime': {
			// `installDirExists === false` is the only reliable first-launch
			// signal: the runtime probes `--version` on every start, so
			// reporting each one would flash a line at every warm start.
			if (event.detail?.installDirExists === true) return null;
			if (event.detail?.installDirExists === false) {
				return 'First launch: preparing the runtime and its dependencies. This can take a few minutes…';
			}
			// Install dir unknown (env not set): say what is happening without
			// claiming this is a first launch.
			return 'Preparing the runtime…';
		}
		case 'runtime_install_failed':
			return 'Runtime setup failed.';
		default:
			return null;
	}
}

/** `42s`, `2m 05s` — short enough to sit at the end of a live line. */
export function formatElapsed(elapsedMs: number): string {
	const totalSeconds = Math.max(0, Math.floor(elapsedMs / 1_000));
	const minutes = Math.floor(totalSeconds / 60);
	const seconds = totalSeconds % 60;
	if (minutes === 0) return `${String(seconds)}s`;
	return `${String(minutes)}m ${String(seconds).padStart(2, '0')}s`;
}

function defaultSink(): BootProgressSink {
	return {
		isTTY: process.stderr.isTTY === true,
		write: (chunk) => {
			process.stderr.write(chunk);
		},
	};
}

/**
 * Build a progress reporter bound to one runtime startup.
 *
 * `onEvent` is shaped to be passed straight to the runtime adapter's
 * `onBootstrapEvent`. `finish` must be called when startup settles — including
 * on failure — otherwise the live line is left behind on screen.
 */
export function createBootProgress(
	sink: BootProgressSink = defaultSink(),
	options: BootProgressOptions = {},
): BootProgress {
	const now = options.now ?? Date.now;
	const tickMs = options.tickMs ?? DEFAULT_TICK_MS;
	const schedule = options.schedule ?? ((tick: () => void) => {
		const timer = setInterval(tick, tickMs);
		timer.unref?.();
		return () => {
			clearInterval(timer);
		};
	});

	let line: string | null = null;
	let startedAt = 0;
	let cancelTick: (() => void) | null = null;
	let done = false;

	function stopTick(): void {
		cancelTick?.();
		cancelTick = null;
	}

	function render(): void {
		if (line === null) return;
		// Rewrite in place and clear any trailing characters from a longer
		// previous phase, so a shrinking message leaves no debris.
		sink.write(`\r${line} (${formatElapsed(now() - startedAt)})\u001b[K`);
	}

	function startTick(): void {
		if (!sink.isTTY || cancelTick) return;
		cancelTick = schedule(render);
	}

	function show(text: string): void {
		if (text === line) return;
		const firstLine = line === null;
		line = text;
		if (firstLine) {
			startedAt = now();
		}
		if (sink.isTTY) {
			render();
			startTick();
			return;
		}
		// A pipe cannot be rewritten: emit one honest line per phase change.
		sink.write(`${text}\n`);
	}

	return {
		onEvent(event) {
			if (done) return;
			if (event.phase === 'runtime_ready') return;
			const text = bootProgressText(event);
			if (text) show(text);
		},
		finish() {
			if (done) return;
			done = true;
			stopTick();
			if (line !== null && sink.isTTY) sink.write(CLEAR_LINE);
			line = null;
		},
	};
}
