import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import { createInterface } from 'node:readline';
import { delimiter } from 'node:path';
import type { TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import { budget } from '../../packages/runtime-bindings/tests/helpers/deadlines.js';

/** Budget for the fixture to come up. See the note at its use. */
const START_TIMEOUT_MS = budget(120_000);

export async function startPythonServer(
	t: TestContext,
	fixture: URL,
	env: Record<string, string> = {},
) {
	const startedAt = performance.now();
	let ready = false;
	const runtime = fileURLToPath(new URL('../../apps/runtime/', import.meta.url));
	const sdk = fileURLToPath(new URL('../../packages/cairnly-sdk/', import.meta.url));
	const python = process.env.CAIRNLY_TEST_PYTHON ?? `${runtime}.venv/${process.platform === 'win32' ? 'Scripts/python.exe' : 'bin/python'}`;
	const child = spawn(python, [fileURLToPath(fixture)], {
		cwd: runtime,
		env: { ...process.env, LOAD_INFRA_ENV: '0', DEV_MODE: 'true',
			PYTHONPATH: [runtime, sdk].join(delimiter), ...env },
		stdio: ['ignore', 'pipe', 'pipe'],
		detached: process.platform !== 'win32',
	});
	let hasClosed = false;
	const closed = new Promise<void>(resolve => child.once('close', () => { hasClosed = true; resolve(); }));
	const lines = createInterface({ input: child.stdout });
	let diagnostic = '';
	child.stderr.setEncoding('utf8').on('data', (chunk) => { diagnostic = (diagnostic + chunk).slice(-16_384); });
	let stopping: Promise<void> | undefined;
	const stop = (crash = false): Promise<void> => stopping ??= (async () => {
		lines.close();
		if (!child.pid || hasClosed) return;
		// A Windows venv launcher is not the interpreter holding SQLite files.
		// Stop its tree before waiting for all inherited output handles to close.
		let forceStop: ReturnType<typeof setTimeout> | undefined;
		if (process.platform === 'win32') {
			await promisify(execFile)('taskkill', ['/pid', String(child.pid), '/T', '/F'], { windowsHide: true, timeout: 5_000 });
		} else {
			const signal = (value: NodeJS.Signals) => {
				try { process.kill(-child.pid!, value); }
				catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error; }
			};
			signal(crash ? 'SIGKILL' : 'SIGTERM');
			forceStop = setTimeout(() => signal('SIGKILL'), 2_000);
		}
		let deadline: ReturnType<typeof setTimeout> | undefined;
		try {
			await Promise.race([closed, new Promise<never>((_, reject) => {
				deadline = setTimeout(() => reject(new Error('Python fixture tree did not close after stop')), budget(5_000));
			})]);
		} finally { clearTimeout(forceStop); clearTimeout(deadline); }
	})();
	t.after(async () => {
		await stop();
		if (!ready) t.diagnostic(`Python fixture never became ready (${Math.round(performance.now() - startedAt)}ms): ${fileURLToPath(fixture)}`);
	});
	const info = await new Promise<{ port: number; version?: string; variant?: string; pingInterval?: number; pingTimeout?: number }>((resolve, reject) => {
		// Starting this fixture means importing the whole runtime -- pydantic-ai,
		// fastmcp, the SDK -- in a fresh interpreter. On a loaded CI container that
		// is the slow part, and thirty seconds was not enough: the failure reads
		// `Python fixture startup timed out: <stderr>`, which puts whatever the
		// process last printed in the message and has been read as the cause more
		// than once. It is not; it is just the only thing on stderr.
		const timer = setTimeout(() => reject(new Error(`Python fixture startup timed out: ${diagnostic}`)), START_TIMEOUT_MS);
		child.once('error', (error) => {
			clearTimeout(timer);
			reject(new Error(`Sync runtime/.venv or set CAIRNLY_TEST_PYTHON: ${error.message}`));
		});
		child.once('exit', (code) => {
			clearTimeout(timer);
			reject(new Error(`Python fixture exited (${code}): ${diagnostic}`));
		});
		lines.on('line', (line) => {
			try {
				const value = JSON.parse(line);
				if (typeof value.port === 'number' && value.ready === true) {
					clearTimeout(timer);
					resolve(value);
				}
			} catch { diagnostic = (diagnostic + '\n' + line).slice(-16_384); }
		});
	});
	const url = `http://127.0.0.1:${info.port}`;
	ready = true;
	t.diagnostic(`Python fixture ready in ${Math.round(performance.now() - startedAt)}ms: ${fileURLToPath(fixture)}`);
	return {
		url, info, stop,
		request: async (path: string, body?: unknown) => {
			const requestStartedAt = performance.now();
			try {
				const response = await fetch(`${url}${path}`, {
					method: body === undefined ? 'GET' : 'POST',
					headers: body === undefined ? undefined : { 'content-type': 'application/json' },
					body: body === undefined ? undefined : JSON.stringify(body),
					signal: AbortSignal.timeout(budget(5_000)),
				});
				assert.equal(response.ok, true, `${path}: ${await response.clone().text()}`);
				return await response.json();
			} catch (error) {
				t.diagnostic(`Python fixture request ${path} failed after ${Math.round(performance.now() - requestStartedAt)}ms`);
				throw error;
			}
		},
	};
}
