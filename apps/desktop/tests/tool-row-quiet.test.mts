import assert from 'node:assert/strict';
import test from 'node:test';

import { formatToolLabel } from 'cairnly-runtime-bindings/tool-labels';
import { toolCallsUnderReview } from '../src/renderer/src/features/chat/components/message-bubble/tool-ui/tool-review.ts';
import { buildToolRowModel } from '../src/renderer/src/features/chat/components/message-bubble/tool-ui/tool-row-model.ts';

const call = (id: string, name: string, extra: Record<string, unknown> = {}) => ({
  type: 'tool_call', id, name, args: '{}', state: 'started', ...extra,
});

test('a review lands on the waiting call of its tool, earliest first', () => {
  const parts = [
    call('done', 'execute', { state: 'completed', output: 'ok' }),
    call('a', 'execute'),
    call('b', 'execute'),
    call('m', 'gitlab__merge_mr'),
  ];
  assert.deepEqual([...toolCallsUnderReview(parts, { r1: 'execute' })], ['a']);
  assert.deepEqual([...toolCallsUnderReview(parts, { r1: 'execute', r2: 'execute' })], ['a', 'b'], 'parallel reviews');
  assert.deepEqual([...toolCallsUnderReview(parts, { r1: 'gitlab__merge_mr' })], ['m']);
});

test('a command that started running is past its review', () => {
  const parts = [call('a', 'execute', { state: 'running' }), call('b', 'execute')];
  assert.deepEqual([...toolCallsUnderReview(parts, { r1: 'execute' }, new Set(['a']))], ['b']);
});

test('no review, or one for a tool with no waiting call, marks nothing', () => {
  const parts = [call('a', 'execute'), call('t', 'task')];
  assert.equal(toolCallsUnderReview(parts, {}).size, 0);
  assert.equal(toolCallsUnderReview(parts, { r1: 'write_file' }).size, 0, 'never guesses another call, e.g. a running task');
  assert.equal(toolCallsUnderReview([call('x', 'execute', { output: 'done' })], { r1: 'execute' }).size, 0);
});

test('a long path keeps its file name: the row uses the full path, not the clipped label', () => {
  const path = '/Users/me/DEV/cairnly/desktop/src/renderer/src/features/chat/components/message-bubble/tool-ui/tool-row.tsx';
  const args = JSON.stringify({ path });
  const label = formatToolLabel('read_file', args, 'completed');
  assert.ok(label.arg && label.arg.length < path.length, 'the label clips long arguments');
  const model = buildToolRowModel({ name: 'read_file', args, state: 'completed', output: '1\tx', label, streamingDiff: null });
  assert.deepEqual(model.target, { kind: 'path', value: path });
  // Args still streaming (the object is not closed): the label's argument stands in.
  const partial = '{"path": "/Users/me/DEV/cairnly/src/app.ts", "offset": 1';
  const streaming = buildToolRowModel({
    name: 'read_file', args: partial, state: 'started', label: formatToolLabel('read_file', partial, 'started'), streamingDiff: null,
  });
  assert.deepEqual(streaming.target, { kind: 'path', value: '/Users/me/DEV/cairnly/src/app.ts' });
});
