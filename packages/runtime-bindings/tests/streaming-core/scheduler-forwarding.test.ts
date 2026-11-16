import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

/**
 * Every scheduler handler the manager offers has to reach the socket.
 *
 * The socket has carried `scheduler_run_completed`,
 * `scheduler_run_input_required` and `scheduler_task_event` since the
 * scheduler landed, and the desktop passed handlers for all three — but the
 * manager forwarded only `onSchedulerMetric`, so the other three were
 * declared, accepted, and dropped. Nothing threw: the socket calls
 * `options.onX?.(data)`, and an option nobody set is simply a no-op.
 *
 * What that cost was invisible by construction — a task list that never
 * refreshed itself, a finished run with no notification, and a run suspended
 * on a question that never said so. Absences do not show up in a screenshot,
 * so this is checked in the source instead: anything the options type
 * declares must appear in the block that builds the socket.
 */
const SOURCE = readFileSync(
  fileURLToPath(new URL('../../src/streaming-core/stream-manager.ts', import.meta.url)),
  'utf8',
);

function declaredSchedulerHandlers(): string[] {
  const options = SOURCE.slice(
    SOURCE.indexOf('export type ChatStreamManagerOptions = {'),
  ).split('\n};')[0];
  return [...options.matchAll(/^\s*(onScheduler\w+)\?:/gm)].map((m) => m[1]);
}

test('every scheduler handler the manager declares is forwarded to the socket', () => {
  const declared = declaredSchedulerHandlers();
  assert.ok(declared.length >= 4, `expected the scheduler handlers, found ${declared}`);
  for (const name of declared) {
    assert.match(
      SOURCE,
      new RegExp(`${name}:\\s*\\(data\\)\\s*=>\\s*\\n?\\s*this\\.options\\.${name}\\?\\.\\(data\\)`),
      `${name} is declared on ChatStreamManagerOptions but never passed to the socket, ` +
        'so anything listening for it gets nothing',
    );
  }
});

test('the socket accepts each of them, so forwarding is not writing into a void', () => {
  const socket = readFileSync(
    fileURLToPath(new URL('../../src/streaming-core/socket.ts', import.meta.url)),
    'utf8',
  );
  for (const name of declaredSchedulerHandlers()) {
    assert.match(
      socket,
      new RegExp(`${name}\\?:`),
      `the manager forwards ${name}, but the socket does not take it`,
    );
  }
});
