import { replaceEqualDeep } from '@tanstack/react-query';
import assert from 'node:assert/strict';
import test from 'node:test';
import type { ContentPart } from 'cairnly-runtime-bindings/structured';
import { buildTimeline } from 'cairnly-runtime-bindings/timeline';

test('a streamed chunk leaves the timeline items it did not touch alone', () => {

  // Which holds only while timeline items are plain data, rebuilt or not.
  const read = (id: string, output: string) => ({
    type: 'tool_call',
    id,
    name: 'read_file',
    args: `{"path":"src/auth/${id}.ts"}`,
    state: 'completed',
    output,
  }) as ContentPart;
  const work = (): ContentPart[] => [
    { type: 'reasoning', content: 'Tracing the refresh path.' } as ContentPart,
    read('refresh', 'export async function refreshToken() {'),
    read('session', 'import { refreshToken } from "./refresh";'),
  ];
  const answer = (content: string) => ({ type: 'text', content }) as ContentPart;

  const before = buildTimeline([...work(), answer('Sessions refresh')]);
  const after = replaceEqualDeep(before, buildTimeline([...work(), answer('Sessions refresh through')]));

  assert.equal(after[0], before[0], 'the finished activity keeps its identity');
  assert.notEqual(after[1], before[1]);
  assert.deepEqual(after[1], { kind: 'text', content: 'Sessions refresh through' });
});
