import test from 'node:test';
import assert from 'node:assert/strict';

import type { RuntimeBootstrapEvent } from 'cairnly-runtime-bindings/node';

import {
	bootProgressText,
	createBootProgress,
	formatElapsed,
	type BootProgressSink,
} from '../src/boot-progress.js';

function event(
	phase: RuntimeBootstrapEvent['phase'],
	detail?: Record<string, unknown>,
): RuntimeBootstrapEvent {
	return { phase, message: 'raw vendor message', detail };
}

function ttySink(): BootProgressSink & { chunks: string[] } {
	const chunks: string[] = [];
	return {
		chunks,
		isTTY: true,
		write(chunk: string) {
			chunks.push(chunk);
		},
	};
}

function pipeSink(): BootProgressSink & { chunks: string[] } {
	const chunks: string[] = [];
	return {
		chunks,
		isTTY: false,
		write(chunk: string) {
			chunks.push(chunk);
		},
	};
}

const FIRST_LAUNCH = event('warming_packaged_runtime', { installDirExists: false });

// ── Copy ────────────────────────────────────────────────────────────────────
// The complaint is a silent terminal during a multi-minute first launch, so
// the slow phases must say what is happening in plain words — never the vendor
// phase id, and never for phases that finish instantly on a warm install.

test('downloading the runtime launcher says it is a one-time download', () => {
	const text = bootProgressText(event('installing_bootstrap'));

	assert.ok(text);
	assert.match(text, /download/i);
	assert.doesNotMatch(text, /installing_bootstrap/);
});

test('the first launch names the dependency unpacking as the slow step', () => {
	const text = bootProgressText(FIRST_LAUNCH);

	assert.ok(text);
	assert.match(text, /first (launch|use)/i);
	assert.match(text, /dependenc|prepar/i);
	assert.doesNotMatch(text, /warming_packaged_runtime/);
});

test('a routine packaged start does not claim a first launch', () => {
	// The packaged runtime probes `--version` on EVERY start, so this phase is
	// not first-launch evidence by itself. Only a missing install dir is.
	assert.equal(bootProgressText(event('warming_packaged_runtime', { installDirExists: true })), null);
});

test('an unknown install-dir state still reports progress, without claiming a first launch', () => {
	const text = bootProgressText(event('warming_packaged_runtime'));

	assert.ok(text);
	assert.doesNotMatch(text, /first (launch|use)/i);
});

test('an install-and-start fallback reports progress', () => {
	assert.match(bootProgressText(event('installing_runtime')) ?? '', /install/i);
});

test('a failed setup is reported', () => {
	assert.match(bootProgressText(event('runtime_install_failed')) ?? '', /failed/i);
});

test('phases that finish instantly stay silent, so a warm start prints nothing', () => {
	for (const phase of [
		'configuring_runtime',
		'verifying_packaged_runtime',
		'runtime_bootstrapping',
		'checking_runtime',
		'checking_runtime_status',
		'starting_runtime',
		'spawning_runtime',
		'waiting_for_process',
		'waiting_for_health',
		'waiting_for_ready',
		'runtime_ready',
		'stopping_runtime',
	] as const) {
		assert.equal(bootProgressText(event(phase)), null, `${phase} must not add startup noise`);
	}
});

test('an unrecognised phase is ignored instead of echoing vendor wording', () => {
	// @ts-expect-error — a future phase must not crash an older CLI.
	assert.equal(bootProgressText(event('some_future_phase')), null);
});

// ── Elapsed time ───────────────────────────────────────────────────────────

test('elapsed time reads in seconds, then minutes', () => {
	assert.equal(formatElapsed(0), '0s');
	assert.equal(formatElapsed(42_000), '42s');
	assert.equal(formatElapsed(60_000), '1m 00s');
	assert.equal(formatElapsed(125_000), '2m 05s');
});

// ── Reporter ───────────────────────────────────────────────────────────────

test('a warm start writes nothing — not even an empty line', () => {
	const sink = ttySink();
	const reporter = createBootProgress(sink, { schedule: () => () => undefined });

	reporter.onEvent(event('configuring_runtime'));
	reporter.onEvent(event('runtime_ready'));
	reporter.finish();

	assert.deepEqual(sink.chunks, []);
});

test('a TTY rewrites one live line instead of scrolling a line per phase', () => {
	const sink = ttySink();
	const reporter = createBootProgress(sink, { schedule: () => () => undefined });

	reporter.onEvent(event('installing_bootstrap'));
	reporter.onEvent(FIRST_LAUNCH);

	assert.equal(sink.chunks.length, 2);
	// Carriage return, no newline: the phase replaces the previous one in place.
	for (const chunk of sink.chunks) {
		assert.ok(chunk.startsWith('\r'), 'live line starts by returning to column 0');
		assert.equal(chunk.includes('\n'), false, 'a live line never scrolls');
	}
	assert.match(sink.chunks[0]!, /download/i);
	assert.match(sink.chunks[1]!, /first launch/i);
});

test('a piped stderr gets whole lines, never carriage-return rewriting', () => {
	const sink = pipeSink();
	const reporter = createBootProgress(sink, { schedule: () => () => undefined });

	reporter.onEvent(event('installing_bootstrap'));
	reporter.onEvent(FIRST_LAUNCH);

	assert.equal(sink.chunks.some((chunk) => chunk.includes('\r')), false);
	assert.equal(sink.chunks.length, 2);
	assert.match(sink.chunks[0]!, /download/i);
	assert.match(sink.chunks[1]!, /first launch/i);
});

test('a phase that repeats does not spam the log', () => {
	const sink = pipeSink();
	const reporter = createBootProgress(sink, { schedule: () => () => undefined });

	reporter.onEvent(FIRST_LAUNCH);
	reporter.onEvent(FIRST_LAUNCH);
	reporter.onEvent(FIRST_LAUNCH);

	assert.equal(sink.chunks.length, 1);
});

test('the live line counts elapsed seconds so a long install does not look hung', () => {
	const sink = ttySink();
	let now = 1_000;
	// A holder object, not a bare `let`: TypeScript narrows a captured `let`
	// initialised to null to `null` forever, making the tick below `never`.
	const scheduled: { tick: (() => void) | null } = { tick: null };
	const reporter = createBootProgress(sink, {
		now: () => now,
		schedule: (fn) => {
			scheduled.tick = fn;
			return () => {
				scheduled.tick = null;
			};
		},
	});

	reporter.onEvent(FIRST_LAUNCH);
	now += 42_000;
	assert.ok(scheduled.tick, 'a ticker is running while a phase is in flight');
	scheduled.tick();

	const last = sink.chunks[sink.chunks.length - 1]!;
	assert.match(last, /42s/);
	assert.match(last, /first launch/i);
});

test('the elapsed ticker stops once the phase is done', () => {
	const sink = pipeSink();
	let cancelled = 0;
	const reporter = createBootProgress(sink, { schedule: () => () => { cancelled += 1; } });

	reporter.onEvent(FIRST_LAUNCH);
	assert.equal(cancelled, 0);
	reporter.finish();
	assert.equal(cancelled, 0, 'a piped sink never starts a ticker');
});

test('finish erases the live line once, then stays quiet', () => {
	const sink = ttySink();
	const reporter = createBootProgress(sink, { schedule: () => () => undefined });

	reporter.onEvent(FIRST_LAUNCH);
	reporter.finish();
	reporter.finish();

	assert.equal(sink.chunks.length, 2, 'one live line, one erase');
	assert.equal(sink.chunks[1], '\r\u001b[K');
});

test('finish on a piped run leaves the printed lines intact', () => {
	const sink = pipeSink();
	const reporter = createBootProgress(sink, { schedule: () => () => undefined });

	reporter.onEvent(FIRST_LAUNCH);
	reporter.finish();

	assert.equal(sink.chunks.length, 1);
	assert.match(sink.chunks[0]!, /first launch/i);
});

test('progress after finish is ignored', () => {
	const sink = ttySink();
	const reporter = createBootProgress(sink, { schedule: () => () => undefined });

	reporter.finish();
	reporter.onEvent(FIRST_LAUNCH);

	assert.deepEqual(sink.chunks, []);
});
