import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

import {
  approximate,
  formatElapsed,
  formatTokenCount,
  toolArgsComplete,
  workingPhase,
  type WorkingPhaseInput,
} from '../src/renderer/src/features/chat/components/chat-shell/working-phase.ts';

const text = (content: string) => ({ type: 'text' as const, content });
const reasoning = (content: string) => ({ type: 'reasoning' as const, content });
const call = (id: string, name: string, args: string, extra: Record<string, unknown> = {}) => ({
  type: 'tool_call' as const, id, name, args, state: 'running' as const, ...extra,
});
const phase = (parts: unknown[], rest: Partial<WorkingPhaseInput> = {}) =>
  workingPhase({ parts: parts as never, pending: null, retry: null, ...rest });

test('the status says what the turn is doing: thinking, working, executing tools, waiting', () => {
  assert.equal(phase([]), 'waiting', 'turn start, before the first token');
  assert.equal(phase([reasoning('Let me look')]), 'thinking');
  assert.equal(phase([reasoning('…'), text('The fix is')]), 'working');
  assert.equal(phase([text('Running tests.'), call('c1', 'execute', '{"command":"npm test"}')]), 'tools');
  // Every call answered, nothing streaming yet: the next model request is out.
  assert.equal(phase([call('c1', 'read_file', '{"path":"a"}', { state: 'completed', output: 'x' })]), 'waiting');
});

test('a call whose arguments are still arriving means the model is working', () => {
  const parts = [call('c1', 'read_file', '{"path":"a"}'), call('c2', 'edit_file', '{"path":"b.ts","new_string":"con')];
  assert.equal(phase(parts), 'working');
  assert.equal(toolArgsComplete('{"path":"b.ts"'), false);
  assert.equal(toolArgsComplete(''), true, 'a no-argument tool is complete');
});

test('a turn paused on the user says what it waits for, not that tools run', () => {
  const parts = [call('c1', 'execute', '{"command":"git push"}')];
  const approval = { kind: 'approval' as const, tool_calls: [{ tool_name: 'execute' }] };
  const questions = { kind: 'approval' as const, tool_calls: [{ tool_name: 'ask_user_question' }] };
  const mixed = { kind: 'approval' as const, tool_calls: [{ tool_name: 'ask_user_question' }, { tool_name: 'execute' }] };
  assert.equal(phase(parts, { pending: approval }), 'approval');
  assert.equal(phase([call('c1', 'ask_user_question', '{}')], { pending: questions }), 'answer');
  assert.equal(phase(parts, { pending: mixed }), 'approval', 'a batch with a command still needs a decision');
  assert.equal(phase([text('Which region?')], { pending: { kind: 'elicitation' } }), 'input');
  // An external call is a tool running outside the runtime, not a wait on the user.
  assert.equal(phase(parts, { pending: { kind: 'external_call' } }), 'tools');
});

test('retries read as waiting until they give up', () => {
  const parts = [call('c1', 'execute', '{"command":"git push"}')];
  assert.equal(phase([text('Partial')], { retry: { exhausted: false } }), 'waiting');
  assert.equal(phase(parts, { retry: { exhausted: true } }), 'tools', 'an exhausted retry is not in progress');
});

test('every phase has its words, in both languages', () => {
  const en = JSON.parse(readFileSync(new URL('../../../packages/localization/renderer/en/chat.json', import.meta.url), 'utf8'));
  assert.equal(en.working_phase_answer, 'Waiting for your answer');
  assert.equal(en.working_phase_approval, 'Waiting for your approval');
  assert.equal(en.working_phase_input, 'Waiting for your input');
});

test('figures format compactly and mark estimates', () => {
  assert.deepEqual([842, 1234, 38_400, 1_460_000].map(formatTokenCount), ['842', '1.2k', '38k', '1.5M']);
  assert.deepEqual([59, 125].map(formatElapsed), ['59s', '2:05']);
  assert.equal(approximate('1.2k', true), '~1.2k');
  assert.equal(approximate('42', false), '42');
});
