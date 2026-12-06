import assert from 'node:assert/strict';
import test from 'node:test';

import { EMPTY_STREAM_STATE, type ChatStreamState } from 'cairnly-runtime-bindings/stream-manager';
import { StreamCoalescer } from '../src/renderer/src/lib/stream-coalescer.ts';

// A controllable raf shim: tests drive frames manually via `runFrame()`. The
// shim only ever holds one pending callback at a time, mirroring the real
// coalescer behavior (it never queues multiple RAF callbacks concurrently).
function makeRaf() {
  let pending: (() => void) | null = null;
  let nextId = 1;
  let activeId: number | null = null;
  return {
    raf: (cb: () => void) => {
      pending = cb;
      activeId = nextId++;
      return activeId;
    },
    cancelRaf: (id: number) => {
      if (id === activeId) {
        pending = null;
        activeId = null;
      }
    },
    runFrame: () => {
      const cb = pending;
      pending = null;
      activeId = null;
      cb?.();
    },
    hasPending: () => pending != null,
  };
}

// Likewise for setTimeout — single pending callback, manually advanced.
function makeTimer() {
  let pending: (() => void) | null = null;
  let nextId = 1;
  let activeId: number | null = null;
  return {
    setTimeoutFn: (cb: () => void, _ms: number) => {
      pending = cb;
      activeId = nextId++;
      return activeId;
    },
    clearTimeoutFn: (id: number) => {
      if (id === activeId) {
        pending = null;
        activeId = null;
      }
    },
    runTimer: () => {
      const cb = pending;
      pending = null;
      activeId = null;
      cb?.();
    },
    hasPending: () => pending != null,
  };
}

function streamState(patch: Partial<ChatStreamState>): ChatStreamState {
  return {
    ...EMPTY_STREAM_STATE,
    subAgentTasks: {},
    ...patch,
  };
}

function captureApply() {
  const calls: Array<{ chatId: string; state: ChatStreamState }> = [];
  return {
    apply: (chatId: string, state: ChatStreamState) => {
      calls.push({ chatId, state });
    },
    calls,
  };
}

test('coalescer: first event for a chat flushes synchronously', () => {
  const raf = makeRaf();
  const { apply, calls } = captureApply();
  const coalescer = new StreamCoalescer({ apply, raf: raf.raf, cancelRaf: raf.cancelRaf });

  coalescer.receive('chat-1', streamState({ status: 'streaming', streamingMessageId: 'a' }), () => {});

  assert.equal(calls.length, 1, 'first event applies immediately');
  assert.equal(calls[0].state.streamingMessageId, 'a');
  assert.equal(raf.hasPending(), false, 'no RAF pending after force-flush');
});

test('coalescer: two rapid streaming deltas within a frame → one applied with the latest state', () => {
  const raf = makeRaf();
  const { apply, calls } = captureApply();
  const coalescer = new StreamCoalescer({ apply, raf: raf.raf, cancelRaf: raf.cancelRaf });

  // First event force-flushes (no prior signature).
  coalescer.receive('chat-1', streamState({ status: 'streaming', streamingMessageId: 'a' }), () => {});
  assert.equal(calls.length, 1);

  // Subsequent pure-delta events buffer.
  coalescer.receive('chat-1', streamState({ status: 'streaming', streamingMessageId: 'a' }), () => {});
  coalescer.receive('chat-1', streamState({ status: 'streaming', streamingMessageId: 'a' }), () => {});
  coalescer.receive('chat-1', streamState({ status: 'streaming', streamingMessageId: 'a' }), () => {});

  assert.equal(calls.length, 1, 'buffered, not yet applied');
  assert.equal(raf.hasPending(), true);

  raf.runFrame();

  assert.equal(calls.length, 2, 'exactly one apply per frame for the latest snapshot');
});

test('coalescer: status → done force-flushes synchronously', () => {
  const raf = makeRaf();
  const { apply, calls } = captureApply();
  const coalescer = new StreamCoalescer({ apply, raf: raf.raf, cancelRaf: raf.cancelRaf });

  // Bring the chat to a known committed state.
  coalescer.receive('chat-1', streamState({ status: 'streaming', streamingMessageId: 'a' }), () => {});
  assert.equal(calls.length, 1);

  // Buffer a delta...
  coalescer.receive('chat-1', streamState({ status: 'streaming', streamingMessageId: 'a' }), () => {});
  assert.equal(calls.length, 1);

  // ... then a 'done' transition: should flush immediately AND consume the
  // pending buffered delta (since 'done' replaces the latest snapshot).
  coalescer.receive('chat-1', streamState({ status: 'done', streamingMessageId: null }), () => {});

  assert.equal(calls.length, 2, "'done' flushes synchronously");
  assert.equal(calls[1].state.status, 'done');
  assert.equal(raf.hasPending(), false, 'pending RAF was cancelled by force-flush');
});

test('coalescer: first visible assistant content bypasses the frame buffer after prompt commit', () => {
  const raf = makeRaf();
  const { apply, calls } = captureApply();
  const coalescer = new StreamCoalescer({ apply, raf: raf.raf, cancelRaf: raf.cancelRaf });
  const pendingAssistant = {
    id: 'pending-1',
    role: 'assistant' as const,
    content: '',
    contentParts: [],
  };

  // Submission paints the optimistic user/assistant turn immediately.
  coalescer.receive(
    'chat-1',
    streamState({
      status: 'submitted',
      streamingMessageId: 'pending-1',
      messages: [pendingAssistant],
    }),
    () => {},
  );
  assert.equal(calls.length, 1);

  // The durable prompt acknowledgement arrives before provider output and
  // changes only the status. It may remain coalesced.
  coalescer.receive(
    'chat-1',
    streamState({
      status: 'streaming',
      streamingMessageId: 'pending-1',
      messages: [pendingAssistant],
    }),
    () => {},
  );

  // The first actual assistant content must replace that pending snapshot
  // synchronously, rather than waiting for the already-scheduled RAF.
  coalescer.receive(
    'chat-1',
    streamState({
      status: 'streaming',
      streamingMessageId: 'pending-1',
      messages: [{
        ...pendingAssistant,
        content: 'H',
        contentParts: [{ type: 'text', content: 'H' }],
      }],
    }),
    () => {},
  );

  assert.equal(calls.length, 2, 'first visible content flushes synchronously');
  assert.equal(calls[1].state.messages[0]?.content, 'H');
  assert.equal(raf.hasPending(), false, 'the stale prompt-commit RAF was cancelled');

  coalescer.receive(
    'chat-1',
    streamState({
      status: 'streaming',
      streamingMessageId: 'pending-1',
      messages: [{
        ...pendingAssistant,
        content: 'He',
        contentParts: [{ type: 'text', content: 'He' }],
      }],
    }),
    () => {},
  );
  assert.equal(calls.length, 2, 'subsequent token churn remains coalesced');
  assert.equal(raf.hasPending(), true);
});

test('coalescer: new pre-content runtime progress bypasses the frame buffer', () => {
  const raf = makeRaf();
  const { apply, calls } = captureApply();
  const coalescer = new StreamCoalescer({ apply, raf: raf.raf, cancelRaf: raf.cancelRaf });
  const emptyAssistant = {
    id: 'pending-1',
    role: 'assistant' as const,
    content: '',
    contentParts: [],
  };

  coalescer.receive(
    'chat-1',
    streamState({
      status: 'submitted',
      streamingMessageId: 'pending-1',
      messages: [emptyAssistant],
    }),
    () => {},
  );
  coalescer.receive(
    'chat-1',
    streamState({
      status: 'streaming',
      streamingMessageId: 'pending-1',
      messages: [emptyAssistant],
    }),
    () => {},
  );
  assert.equal(calls.length, 1);
  assert.equal(raf.hasPending(), true);

  coalescer.receive(
    'chat-1',
    streamState({
      status: 'streaming',
      streamingMessageId: 'pending-1',
      messages: [emptyAssistant],
      runtimeStatusMessage: 'Requesting completion from llm-1.',
    }),
    () => {},
  );

  assert.equal(calls.length, 2, 'runtime progress flushes synchronously');
  assert.equal(calls[1].state.runtimeStatusMessage, 'Requesting completion from llm-1.');
  assert.equal(raf.hasPending(), false, 'the stale prompt-commit RAF was cancelled');
});

test('coalescer: pendingDeferred input flip force-flushes synchronously', () => {
  const raf = makeRaf();
  const { apply, calls } = captureApply();
  const coalescer = new StreamCoalescer({ apply, raf: raf.raf, cancelRaf: raf.cancelRaf });

  coalescer.receive('chat-1', streamState({ status: 'streaming', streamingMessageId: 'a' }), () => {});
  assert.equal(calls.length, 1);

  coalescer.receive(
    'chat-1',
    streamState({
      status: 'streaming',
      streamingMessageId: 'a',
      pendingDeferred: {
        kind: 'approval',
        request_id: 'req-9',
        tool_calls: [],
      },
    }),
    () => {},
  );

  assert.equal(calls.length, 2, 'approval flip is user-blocking, flushed now');
  assert.equal(calls[1].state.pendingDeferred?.request_id, 'req-9');

  coalescer.receive(
    'chat-1',
    streamState({ status: 'streaming', streamingMessageId: 'a', pendingDeferred: null }),
    () => {},
  );
  assert.equal(calls.length, 3, 'input resolution flushes synchronously');

  coalescer.receive(
    'chat-1',
    streamState({
      status: 'streaming',
      streamingMessageId: 'a',
      pendingDeferred: { kind: 'elicitation', request_id: 'question-1' },
    }),
    () => {},
  );
  assert.equal(calls.length, 4, 'elicitation requests flush synchronously');

  coalescer.receive(
    'chat-1',
    streamState({
      status: 'streaming',
      streamingMessageId: 'a',
      pendingDeferred: {
        kind: 'external_call',
        tool_calls: [{ tool_call_id: 'tool-1', tool_name: 'test' }],
      },
    }),
    () => {},
  );
  assert.equal(calls.length, 5, 'external-call requests flush synchronously');
});

test('coalescer: streamingMessageId swap (pendingId → realId) force-flushes', () => {
  const raf = makeRaf();
  const { apply, calls } = captureApply();
  const coalescer = new StreamCoalescer({ apply, raf: raf.raf, cancelRaf: raf.cancelRaf });

  coalescer.receive('chat-1', streamState({ status: 'streaming', streamingMessageId: 'pending-1' }), () => {});
  assert.equal(calls.length, 1);

  coalescer.receive('chat-1', streamState({ status: 'streaming', streamingMessageId: 'real-1' }), () => {});

  assert.equal(calls.length, 2, 'id swap must not lag a frame');
  assert.equal(calls[1].state.streamingMessageId, 'real-1');
});

test('coalescer: EMPTY_STREAM_STATE per-chat clear drops pending buffer and applies clear', () => {
  const raf = makeRaf();
  const { apply, calls } = captureApply();
  const coalescer = new StreamCoalescer({ apply, raf: raf.raf, cancelRaf: raf.cancelRaf });

  const clears: string[] = [];
  const onClear = (id: string) => clears.push(id);

  coalescer.receive('chat-1', streamState({ status: 'streaming', streamingMessageId: 'a' }), onClear);
  assert.equal(calls.length, 1);

  coalescer.receive('chat-1', streamState({ status: 'streaming', streamingMessageId: 'a' }), onClear);
  assert.equal(calls.length, 1, 'buffered');
  assert.equal(raf.hasPending(), true);

  coalescer.receive('chat-1', EMPTY_STREAM_STATE, onClear);

  assert.deepEqual(clears, ['chat-1']);
  // Run the (possibly leftover) RAF — must not resurrect the chat.
  raf.runFrame();
  assert.equal(calls.length, 1, 'no late flush for the cleared chat');
});

test('coalescer: dropAll cancels pending RAF and clears buffers', () => {
  const raf = makeRaf();
  const { apply, calls } = captureApply();
  const coalescer = new StreamCoalescer({ apply, raf: raf.raf, cancelRaf: raf.cancelRaf });

  let clearedAll = false;
  const onClearAll = () => { clearedAll = true; };

  coalescer.receive('chat-1', streamState({ status: 'streaming', streamingMessageId: 'a' }), () => {});
  coalescer.receive('chat-2', streamState({ status: 'streaming', streamingMessageId: 'b' }), () => {});
  coalescer.receive('chat-1', streamState({ status: 'streaming', streamingMessageId: 'a' }), () => {});
  coalescer.receive('chat-2', streamState({ status: 'streaming', streamingMessageId: 'b' }), () => {});
  assert.equal(calls.length, 2, 'first events for chat-1 and chat-2 applied');

  coalescer.receiveClearAll(onClearAll);

  assert.equal(clearedAll, true);
  assert.equal(raf.hasPending(), false, 'pending RAF cancelled');

  // Running a frame anyway should be a no-op (nothing pending).
  raf.runFrame();
  assert.equal(calls.length, 2, 'no late flush after dropAll');
});

test('coalescer: per-chat buffers are independent — clearing chat-1 does not affect chat-2', () => {
  const raf = makeRaf();
  const { apply, calls } = captureApply();
  const coalescer = new StreamCoalescer({ apply, raf: raf.raf, cancelRaf: raf.cancelRaf });

  coalescer.receive('chat-1', streamState({ status: 'streaming', streamingMessageId: 'a' }), () => {});
  coalescer.receive('chat-2', streamState({ status: 'streaming', streamingMessageId: 'b' }), () => {});
  // Buffer a delta for chat-2.
  coalescer.receive('chat-2', streamState({ status: 'streaming', streamingMessageId: 'b' }), () => {});
  assert.equal(calls.length, 2);

  // Clear chat-1 (no pending buffer, but must not collateral-damage chat-2).
  coalescer.receive('chat-1', EMPTY_STREAM_STATE, () => {});

  // chat-2's buffered delta should still flush on the next frame.
  raf.runFrame();
  assert.equal(calls.length, 3);
  assert.equal(calls[2].chatId, 'chat-2');
});

// === Piece D — tiered fg/bg coalescing ===

test('Piece D: foreground chat flushes on RAF, background chat flushes on timer', () => {
  const raf = makeRaf();
  const timer = makeTimer();
  const { apply, calls } = captureApply();
  const visible = new Set<string>(['chat-fg']);
  const coalescer = new StreamCoalescer({
    apply,
    isForeground: (id) => visible.has(id),
    raf: raf.raf,
    cancelRaf: raf.cancelRaf,
    setTimeoutFn: timer.setTimeoutFn,
    clearTimeoutFn: timer.clearTimeoutFn,
  });

  // First event for each chat force-flushes (no prior signature).
  coalescer.receive('chat-fg', streamState({ status: 'streaming', streamingMessageId: 'a' }), () => {});
  coalescer.receive('chat-bg', streamState({ status: 'streaming', streamingMessageId: 'b' }), () => {});
  assert.equal(calls.length, 2);

  // Pure streaming deltas — fg goes to RAF buffer, bg goes to timer buffer.
  coalescer.receive('chat-fg', streamState({ status: 'streaming', streamingMessageId: 'a' }), () => {});
  coalescer.receive('chat-bg', streamState({ status: 'streaming', streamingMessageId: 'b' }), () => {});
  assert.equal(calls.length, 2, 'both buffered, neither flushed yet');
  assert.equal(raf.hasPending(), true, 'fg RAF scheduled');
  assert.equal(timer.hasPending(), true, 'bg timer scheduled');

  // Run the RAF — only the foreground chat flushes.
  raf.runFrame();
  assert.equal(calls.length, 3);
  assert.equal(calls[2].chatId, 'chat-fg');
  assert.equal(timer.hasPending(), true, 'bg timer still pending');

  // Run the timer — only the background chat flushes.
  timer.runTimer();
  assert.equal(calls.length, 4);
  assert.equal(calls[3].chatId, 'chat-bg');
});

test('Piece D: dropAll cancels both the pending RAF and the pending background timer', () => {
  const raf = makeRaf();
  const timer = makeTimer();
  const { apply, calls } = captureApply();
  const visible = new Set<string>();
  const coalescer = new StreamCoalescer({
    apply,
    isForeground: (id) => visible.has(id),
    raf: raf.raf,
    cancelRaf: raf.cancelRaf,
    setTimeoutFn: timer.setTimeoutFn,
    clearTimeoutFn: timer.clearTimeoutFn,
  });
  visible.add('chat-fg');

  coalescer.receive('chat-fg', streamState({ status: 'streaming', streamingMessageId: 'a' }), () => {});
  coalescer.receive('chat-bg', streamState({ status: 'streaming', streamingMessageId: 'b' }), () => {});
  // Buffer deltas in both tiers.
  coalescer.receive('chat-fg', streamState({ status: 'streaming', streamingMessageId: 'a' }), () => {});
  coalescer.receive('chat-bg', streamState({ status: 'streaming', streamingMessageId: 'b' }), () => {});
  assert.equal(raf.hasPending(), true);
  assert.equal(timer.hasPending(), true);
  const baseCount = calls.length;

  coalescer.receiveClearAll(() => {});

  assert.equal(raf.hasPending(), false, 'RAF cancelled');
  assert.equal(timer.hasPending(), false, 'timer cancelled');
  raf.runFrame();
  timer.runTimer();
  assert.equal(calls.length, baseCount, 'no late flushes after dropAll');
});

test('Piece D: promoteForeground drains background buffer into the next RAF flush', () => {
  const raf = makeRaf();
  const timer = makeTimer();
  const { apply, calls } = captureApply();
  const visible = new Set<string>();
  const coalescer = new StreamCoalescer({
    apply,
    isForeground: (id) => visible.has(id),
    raf: raf.raf,
    cancelRaf: raf.cancelRaf,
    setTimeoutFn: timer.setTimeoutFn,
    clearTimeoutFn: timer.clearTimeoutFn,
  });

  // chat-x starts in the background, accumulates a buffered delta.
  coalescer.receive('chat-x', streamState({ status: 'streaming', streamingMessageId: 'a' }), () => {});
  coalescer.receive('chat-x', streamState({ status: 'streaming', streamingMessageId: 'a' }), () => {});
  assert.equal(calls.length, 1, 'first event force-flushed; delta buffered in bg');
  assert.equal(timer.hasPending(), true);

  // User focuses the chat — host promotes it.
  visible.add('chat-x');
  coalescer.promoteForeground('chat-x');

  assert.equal(raf.hasPending(), true, 'fg RAF now scheduled for promoted chat');

  raf.runFrame();
  assert.equal(calls.length, 2, 'buffered delta flushed via fg path');
  assert.equal(calls[1].chatId, 'chat-x');
});

test('Piece D: tier flip mid-stream scrubs the other tier buffer to avoid out-of-order apply', () => {
  const raf = makeRaf();
  const timer = makeTimer();
  const { apply, calls } = captureApply();
  let isFg = true;
  const coalescer = new StreamCoalescer({
    apply,
    isForeground: () => isFg,
    raf: raf.raf,
    cancelRaf: raf.cancelRaf,
    setTimeoutFn: timer.setTimeoutFn,
    clearTimeoutFn: timer.clearTimeoutFn,
  });

  // Start in fg, buffer a delta.
  coalescer.receive('chat-x', streamState({ status: 'streaming', streamingMessageId: 'a' }), () => {});
  coalescer.receive('chat-x', streamState({ status: 'streaming', streamingMessageId: 'a' }), () => {});
  assert.equal(raf.hasPending(), true);
  assert.equal(timer.hasPending(), false);

  // Tier flips to bg before the RAF fires (pane closed). Next event goes
  // through `schedule` and must scrub the fg buffer so we don't apply the
  // stale fg snapshot after the newer bg one lands.
  isFg = false;
  coalescer.receive('chat-x', streamState({ status: 'streaming', streamingMessageId: 'a' }), () => {});

  // Now run the RAF — there should be nothing for it to apply.
  const before = calls.length;
  raf.runFrame();
  assert.equal(calls.length, before, 'no late fg flush after tier flip');

  // And the bg timer should flush the latest snapshot.
  timer.runTimer();
  assert.equal(calls.length, before + 1);
  assert.equal(calls[before].chatId, 'chat-x');
});

test('coalescer: a hidden page keeps a visible chat current on the timer and catches up as it shows', () => {
  const raf = makeRaf();
  const timer = makeTimer();
  const { apply, calls } = captureApply();
  let hidden = false;
  const coalescer = new StreamCoalescer({ apply, ...raf, ...timer, isPageHidden: () => hidden });
  const delta = (content: string) => streamState({ status: 'streaming', streamingMessageId: 'a',
    messages: [{ id: 'a', role: 'assistant', content, contentParts: [{ type: 'text', content }] }] as ChatStreamState['messages'] });
  coalescer.receive('chat-1', delta('one'), () => {});
  coalescer.receive('chat-1', delta('one two'), () => {});
  assert.equal(raf.hasPending(), true, 'visible: waits for a frame');

  // The window goes behind another app: no frame will come.
  hidden = true;
  coalescer.onVisibilityChange();
  assert.equal(raf.hasPending(), false);
  assert.equal(timer.hasPending(), true, 'the waiting delta moved onto the timer');
  timer.runTimer();
  assert.equal(calls.at(-1)?.state.messages[0]?.content, 'one two');

  coalescer.receive('chat-1', delta('one two three'), () => {});
  assert.equal(raf.hasPending(), false, 'hidden: no frame requested');
  assert.equal(timer.hasPending(), true);
  coalescer.receive('chat-1', delta('one two three four'), () => {});

  // Back in front: applied at once, before the first frame.
  hidden = false;
  coalescer.onVisibilityChange();
  assert.equal(calls.at(-1)?.state.messages[0]?.content, 'one two three four');
  assert.equal(timer.hasPending(), false);
  assert.equal(raf.hasPending(), false);
});
