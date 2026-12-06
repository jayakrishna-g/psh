import assert from 'node:assert/strict';
import test from 'node:test';

import { EMPTY_STREAM_STATE, type ChatStreamState } from 'cairnly-runtime-bindings/stream-manager';
import type { StructuredMessage } from 'cairnly-runtime-bindings/structured';
import type { ChatSummary } from 'cairnly-runtime-bindings/types';
import {
  DEFAULT_CHARS_PER_TOKEN,
  UNCALIBRATED,
  advanceTurnOutputMeter,
  calibrate,
  charsPerToken,
  isCalibrated,
  startTurnOutputMeter,
  streamedOutputChars,
  turnOutputTokens,
} from '../src/renderer/src/features/chat/lib/turn-output.ts';
import { chatStreamKey } from '../src/renderer/src/features/chat/state/chat-stream-store.ts';
import { TurnOutputMeters } from '../src/renderer/src/features/chat/state/turn-output-meters.ts';

test('the counter is the provider count for finished requests plus an estimate for the one streaming', () => {
  let meter = startTurnOutputMeter({ reported: 1_000, chars: 0, messageId: 'm' });
  // First request streaming, nothing measured yet: all estimate, at the default ratio.
  assert.deepEqual(turnOutputTokens(meter, 'm', 800), { tokens: 200, estimated: true });
  // It finishes, and the provider counts 400 tokens for those 800 characters.
  meter = advanceTurnOutputMeter(meter, { reported: 1_400, chars: 800, messageId: 'm' });
  assert.deepEqual(turnOutputTokens(meter, 'm', 800), { tokens: 400, estimated: false }, 'snaps to the real count');
  // The next request is estimated at this chat's own 2 characters per token.
  assert.equal(charsPerToken(meter.calibration), 2);
  assert.deepEqual(turnOutputTokens(meter, 'm', 1_000), { tokens: 500, estimated: true });
});

test('requests that cannot be measured never calibrate', () => {
  // Too short: a tool call's name and framing outweigh its arguments.
  assert.equal(calibrate(UNCALIBRATED, 120, 60), UNCALIBRATED);
  // Implausible: reasoning the provider billed but the stream never showed, or the reverse.
  assert.equal(calibrate(UNCALIBRATED, 800, 3_000), UNCALIBRATED);
  assert.equal(calibrate(UNCALIBRATED, 9_000, 1_000), UNCALIBRATED);
  const measured = calibrate(calibrate(UNCALIBRATED, 1_200, 300), 600, 300);
  assert.deepEqual(measured, { chars: 1_800, tokens: 600 });
  assert.equal(charsPerToken(measured), 3, 'pooled, so long replies weigh more');
  assert.equal(isCalibrated(UNCALIBRATED), false);
  assert.equal(charsPerToken(UNCALIBRATED), DEFAULT_CHARS_PER_TOKEN);
});

test('a reply that is rewound, rewritten or moved never miscounts', () => {
  let meter = startTurnOutputMeter({ reported: 0, chars: 0, messageId: 'm' });
  assert.equal(advanceTurnOutputMeter(meter, { reported: 0, chars: 900, messageId: 'm' }), meter, 'streaming alone changes nothing');
  // A retry discards its partial reply: the estimate follows what is left.
  assert.deepEqual(turnOutputTokens(meter, 'm', 100), { tokens: 25, estimated: true });
  meter = advanceTurnOutputMeter(meter, { reported: 300, chars: 1_200, messageId: 'm' });
  assert.deepEqual(meter.calibration, { chars: 1_200, tokens: 300 }, 'the retry that finished calibrates');
  // Rewritten to less than was reported: nothing to estimate, and the next
  // report can't be paired with what streamed.
  meter = advanceTurnOutputMeter(meter, { reported: 300, chars: 700, messageId: 'm' });
  assert.deepEqual(turnOutputTokens(meter, 'm', 700), { tokens: 300, estimated: false });
  meter = advanceTurnOutputMeter(meter, { reported: 700, chars: 2_300, messageId: 'm' });
  assert.deepEqual(meter.calibration, { chars: 1_200, tokens: 300 });
  // The committed message replaces the streaming one: same text, a new id.
  meter = advanceTurnOutputMeter(meter, { reported: 700, chars: 2_300, messageId: 'committed' });
  assert.deepEqual(turnOutputTokens(meter, 'committed', 2_300), { tokens: 700, estimated: false });
  // A frame still showing the old message adds nothing rather than double counting.
  assert.deepEqual(turnOutputTokens(meter, 'm', 2_500), { tokens: 700, estimated: false });
});

test('streamed output counts text, reasoning and tool arguments, not results', () => {
  assert.equal(streamedOutputChars([
    { type: 'text', content: 'hello' },
    { type: 'reasoning', content: 'hmm' },
    { type: 'tool_call', id: '1', name: 'read_file', args: '{"a":1}', state: 'running' },
    { type: 'tool_result', id: '1', name: 'read_file', output: 'ignored' },
  ]), 5 + 3 + 7);
});

const chat = (outputTokens: number | null) => ({
  chat_id: 'c',
  title: 'Chat',
  status: 'open',
  workspace_id: 'ws',
  extra: {},
  cumulative_usage: outputTokens === null
    ? null
    : { input_tokens: 0, output_tokens: outputTokens, total_tokens: outputTokens },
}) as unknown as ChatSummary;
const reply = (id: string, content: string): StructuredMessage => ({
  id, role: 'assistant', content, contentParts: [{ type: 'text', content }],
});
const state = (patch: Partial<ChatStreamState>): ChatStreamState => ({
  ...EMPTY_STREAM_STATE, subAgentTasks: {}, ...patch,
});

test('meters pair each report with what its request streamed, even when the turn ends right after', () => {
  const meters = new TurnOutputMeters();
  const key = chatStreamKey('ws', 'c');
  let wakes = 0;
  meters.subscribe(key, () => { wakes += 1; });

  // A brand-new chat, never billed.
  meters.observe('ws', 'c', state({ status: 'submitted', chat: chat(null), streamingMessageId: 'a1' }));
  assert.equal(meters.get(key)?.base, 0);
  const answer = '模型输出'.repeat(150);
  for (const end of [200, 400, 600]) {
    meters.observe('ws', 'c', state({
      status: 'streaming', chat: chat(null), streamingMessageId: 'a1', messages: [reply('a1', answer.slice(0, end))],
    }));
  }
  // The usage report, then the committed reply and the end: separate events
  // the renderer may paint as one frame, by which time the reply is gone.
  meters.observe('ws', 'c', state({
    status: 'streaming', chat: chat(480), streamingMessageId: 'a1', messages: [reply('a1', answer)],
  }));
  meters.observe('ws', 'c', state({
    status: 'done', chat: chat(480), streamingMessageId: null, messages: [reply('saved', answer)],
  }));
  assert.equal(meters.get(key), null, 'no meter between turns');
  assert.deepEqual(meters.calibration(key), { chars: 600, tokens: 480 });
  assert.equal(wakes, 3, 'start, report, end — never per token');

  // The next turn starts calibrated: Chinese here runs 1.25 characters per token.
  meters.observe('ws', 'c', state({ status: 'submitted', chat: chat(480), streamingMessageId: 'a2' }));
  const next = meters.get(key)!;
  assert.equal(next.base, 480);
  assert.deepEqual(turnOutputTokens(next, 'a2', 250), { tokens: 200, estimated: true });

  meters.observe('ws', 'c', EMPTY_STREAM_STATE);
  assert.equal(meters.get(key), null);
  assert.equal(isCalibrated(meters.calibration(key)), false, 'a cleared chat starts over');
});
