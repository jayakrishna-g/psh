import assert from 'node:assert/strict';
import test from 'node:test';

import {
  CONSOLE_BUFFER_LIMIT,
  RingBuffer,
  callFrameLocation,
  clampDiagnosticsLimit,
  consoleEntryFromApiCall,
  consoleEntryFromException,
  consoleLevel,
  isNetworkProblem,
  renderConsoleArgs,
  selectConsoleEntries,
  selectNetworkEntries,
} from '../src/main/services/browser/browser-diagnostics.js';
import type {
  ChatBrowserConsoleEntry,
  ChatBrowserNetworkEntry,
} from '../src/shared/browser-surface-types.js';

function consoleEntry(
  level: string,
  text: string,
  at = 0,
): ChatBrowserConsoleEntry {
  return { level, text, at };
}

function networkEntry(overrides: Partial<ChatBrowserNetworkEntry> = {}): ChatBrowserNetworkEntry {
  return { method: 'GET', url: 'https://example.test/', at: 0, ...overrides };
}

test('RingBuffer keeps the newest entries and counts what it dropped', () => {
  const buffer = new RingBuffer<number>(3);
  for (const value of [1, 2, 3, 4, 5]) buffer.push(value);

  assert.deepEqual(buffer.read(), [3, 4, 5]);
  assert.equal(buffer.dropped, 2);
  assert.equal(buffer.size, 3);
});

test('RingBuffer read(limit) returns the most recent N, not the oldest', () => {
  const buffer = new RingBuffer<string>(10);
  for (const value of ['a', 'b', 'c', 'd']) buffer.push(value);

  assert.deepEqual(buffer.read(2), ['c', 'd']);
  // A limit at or above the contents is the whole buffer, not an error.
  assert.deepEqual(buffer.read(99), ['a', 'b', 'c', 'd']);
  assert.deepEqual(buffer.read(0), ['a', 'b', 'c', 'd']);
});

test('RingBuffer.clear resets the drop count too', () => {
  const buffer = new RingBuffer<number>(1);
  buffer.push(1);
  buffer.push(2);
  assert.equal(buffer.dropped, 1);

  buffer.clear();

  assert.deepEqual(buffer.read(), []);
  // A cleared buffer describes a fresh page; a stale drop count would suggest
  // it is showing a tail of that page when it is showing all of it.
  assert.equal(buffer.dropped, 0);
});

test('clampDiagnosticsLimit defaults and bounds the request', () => {
  assert.equal(clampDiagnosticsLimit(undefined), 50);
  assert.equal(clampDiagnosticsLimit(Number.NaN), 50);
  assert.equal(clampDiagnosticsLimit(10), 10);
  assert.equal(clampDiagnosticsLimit(0), 1);
  assert.equal(clampDiagnosticsLimit(-5), 1);
  assert.equal(clampDiagnosticsLimit(10_000), CONSOLE_BUFFER_LIMIT);
  assert.equal(clampDiagnosticsLimit(7.9), 7);
});

test('consoleLevel maps CDP names onto the ones callers filter by', () => {
  assert.equal(consoleLevel('warning'), 'warn');
  assert.equal(consoleLevel('assert'), 'error');
  assert.equal(consoleLevel('error'), 'error');
  assert.equal(consoleLevel('log'), 'log');
  assert.equal(consoleLevel(undefined), 'log');
});

test('renderConsoleArgs renders primitives, described objects, and the fallback', () => {
  assert.equal(
    renderConsoleArgs([
      { type: 'string', value: 'total' },
      { type: 'number', value: 42 },
      { type: 'boolean', value: false },
    ]),
    'total 42 false',
  );
  assert.equal(
    renderConsoleArgs([{ type: 'object', description: 'TypeError: nope' }]),
    'TypeError: nope',
  );
  // A plain object arrives with neither `value` nor `description`.
  assert.equal(renderConsoleArgs([{ type: 'object' }]), '[object]');
  assert.equal(renderConsoleArgs(undefined), '');
});

test('renderConsoleArgs caps one runaway log line', () => {
  const rendered = renderConsoleArgs([{ type: 'string', value: 'x'.repeat(5000) }]);

  assert.equal(rendered.length, 2000);
});

test('callFrameLocation reports the top frame with a one-based line', () => {
  assert.deepEqual(
    callFrameLocation({ callFrames: [{ url: 'https://a.test/app.js', lineNumber: 41 }] }),
    { url: 'https://a.test/app.js', lineNumber: 42 },
  );
  assert.deepEqual(callFrameLocation({ callFrames: [] }), {});
  assert.deepEqual(callFrameLocation(undefined), {});
});

test('consoleEntryFromApiCall shapes a console call into an entry', () => {
  const entry = consoleEntryFromApiCall(
    {
      type: 'warning',
      args: [{ type: 'string', value: 'slow render' }],
      stackTrace: { callFrames: [{ url: 'https://a.test/app.js', lineNumber: 9 }] },
    },
    1234,
  );

  assert.deepEqual(entry, {
    level: 'warn',
    text: 'slow render',
    url: 'https://a.test/app.js',
    lineNumber: 10,
    at: 1234,
  });
});

test('consoleEntryFromException splits the stack from the summary line', () => {
  const entry = consoleEntryFromException(
    {
      exceptionDetails: {
        url: 'https://a.test/app.js',
        lineNumber: 17,
        exception: {
          description: 'TypeError: x is not a function\n    at render (app.js:18:7)',
        },
      },
    },
    99,
  );

  assert.equal(entry?.level, 'exception');
  assert.equal(entry?.text, 'TypeError: x is not a function');
  assert.match(entry?.stack ?? '', /at render/);
  assert.equal(entry?.lineNumber, 18);
});

test('consoleEntryFromException falls back through description, text, then a default', () => {
  assert.equal(
    consoleEntryFromException({ exceptionDetails: { text: 'Script error.' } }, 0)?.text,
    'Script error.',
  );
  assert.equal(consoleEntryFromException({}, 0)?.text, 'Uncaught exception');
  // A single-line throw has no stack worth reporting separately.
  assert.equal(
    consoleEntryFromException({ exceptionDetails: { text: 'Script error.' } }, 0)?.stack,
    undefined,
  );
});

test('selectConsoleEntries filters by level before applying the limit', () => {
  // The error is the OLDEST entry, then a wall of routine logs longer than the
  // default limit. Capping to the newest 50 first would drop it entirely, which
  // is exactly the failure mode being guarded.
  const entries = [
    consoleEntry('error', 'the actual failure', 0),
    ...Array.from({ length: 80 }, (_unused, index) => consoleEntry('log', `log ${index}`, index + 1)),
  ];

  const errors = selectConsoleEntries(entries, 'error', undefined);

  assert.deepEqual(errors.map((entry) => entry.text), ['the actual failure']);
});

test('selectConsoleEntries matches the level case-insensitively and keeps the newest', () => {
  const entries = [
    consoleEntry('error', 'first', 1),
    consoleEntry('log', 'noise', 2),
    consoleEntry('error', 'second', 3),
  ];

  assert.deepEqual(
    selectConsoleEntries(entries, '  ERROR  ', 1).map((entry) => entry.text),
    ['second'],
  );
  assert.equal(selectConsoleEntries(entries, undefined, undefined).length, 3);
});

test('isNetworkProblem covers outright failures and error statuses', () => {
  assert.equal(isNetworkProblem(networkEntry({ failed: true })), true);
  assert.equal(isNetworkProblem(networkEntry({ status: 404 })), true);
  assert.equal(isNetworkProblem(networkEntry({ status: 500 })), true);
  assert.equal(isNetworkProblem(networkEntry({ status: 200 })), false);
  assert.equal(isNetworkProblem(networkEntry({ status: 302 })), false);
  // Still in flight: no status yet, and not a problem.
  assert.equal(isNetworkProblem(networkEntry()), false);
});

test('selectNetworkEntries narrows to problems before applying the limit', () => {
  // Failure first, then more successful requests than the default limit — a page
  // makes hundreds of requests after the one that broke.
  const entries = [
    networkEntry({ url: 'https://example.test/api', status: 503 }),
    ...Array.from({ length: 80 }, () => networkEntry({ status: 200 })),
  ];

  const problems = selectNetworkEntries(entries, true, undefined);

  assert.deepEqual(problems.map((entry) => entry.url), ['https://example.test/api']);
  assert.equal(selectNetworkEntries(entries, false, undefined).length, 50);
});
