import assert from 'node:assert/strict';
import test from 'node:test';

import {
  FOLLOW_REARM_THRESHOLD_PX,
  openingTranscriptPosition,
  PROGRAMMATIC_SCROLL_WINDOW_MS,
  TranscriptScrollController,
  TURN_ANCHOR_PEEK_PX,
  type TranscriptScrollSurface,
} from '../src/renderer/src/features/chat/components/chat-shell/transcript-scroll-controller.ts';
import {
  clearChatScrollMemoryForTests,
  forgetChatScroll,
  recallChatScroll,
  rememberChatScroll,
} from '../src/renderer/src/features/chat/components/chat-shell/chat-scroll-memory.ts';
import { fitRowsContainer, isTranscriptScrollKey } from '../src/renderer/src/features/chat/components/chat-shell/use-transcript-scroll.ts';
import {
  clearDisclosureMemoryForTests,
  disclosureKey,
  recallDisclosures,
  rememberDisclosures,
} from '../src/renderer/src/features/chat/components/message-bubble/disclosure-memory.ts';

const PADDING = 24;

/** A viewport over stacked rows, with the controller's spacer at the end. */
function createSurface(rows: Array<[string, number]>, clientHeight = 600) {
  const state = { rows, scrollTop: 0, spacer: 0, clientHeight, scrolls: 0 };
  const contentHeight = () => state.rows.reduce((total, [, height]) => total + height, 0);
  const surface: TranscriptScrollSurface = {
    get scrollTop() { return state.scrollTop; },
    // A short transcript still fills the viewport (min-height), like the app.
    get scrollHeight() { return Math.max(state.clientHeight, PADDING * 2 + contentHeight() + state.spacer); },
    get clientHeight() { return state.clientHeight; },
    scrollTo(top) {
      state.scrolls += 1;
      state.scrollTop = Math.min(Math.max(0, top), Math.max(0, surface.scrollHeight - state.clientHeight));
    },
    contentBottom() {
      return PADDING * 2 + contentHeight();
    },
    rowTop(key) {
      let top = PADDING;
      for (const [rowKey, height] of state.rows) {
        if (rowKey === key) return top;
        top += height;
      }
      return null;
    },
    setSpacer(height) {
      state.spacer = height;
      // A shrinking document clamps scrollTop like a real browser.
      state.scrollTop = Math.min(state.scrollTop, Math.max(0, surface.scrollHeight - state.clientHeight));
    },
  };
  const grow = (key: string, height: number) => {
    state.rows = state.rows.map(([rowKey, current]) => [rowKey, rowKey === key ? height : current]);
  };
  const append = (key: string, height: number) => {
    state.rows = [...state.rows, [key, height]];
  };
  return { surface, state, grow, append };
}

function createClock() {
  let time = 0;
  return { now: () => time, advance: (ms: number) => { time += ms; } };
}

test('a sent turn is anchored near the top and the reply streams into the room below', () => {
  const clock = createClock();
  const { surface, state, grow, append } = createSurface([['a1', 900], ['u1', 80], ['a2', 700]]);
  const controller = new TranscriptScrollController(surface, { now: clock.now });
  controller.scrollToEnd();

  append('u2', 60);
  append('a3', 20);
  controller.anchorTurn('u2');
  const anchorTop = surface.rowTop('u2')!;
  assert.equal(controller.mode, 'anchored');
  assert.equal(state.scrollTop, anchorTop - TURN_ANCHOR_PEEK_PX);
  assert.ok(state.spacer > 0, 'room is made below the new turn');

  // The reply grows but still fits: nothing moves, the room shrinks.
  const room = state.spacer;
  grow('a3', 200);
  controller.layout();
  assert.equal(controller.mode, 'anchored');
  assert.equal(state.scrollTop, anchorTop - TURN_ANCHOR_PEEK_PX);
  assert.equal(state.spacer, room - 180);

  // Once the reply fills the room the view follows the live edge.
  grow('a3', 1200);
  controller.layout();
  assert.equal(controller.mode, 'follow');
  assert.equal(state.spacer, 0);
  assert.equal(state.scrollTop, surface.scrollHeight - state.clientHeight);
  grow('a3', 1500);
  controller.layout();
  assert.equal(state.scrollTop, surface.scrollHeight - state.clientHeight);
});

test('scrolling up releases the live edge and reaching the end resumes it', () => {
  const clock = createClock();
  const { surface, state, grow } = createSurface([['u1', 80], ['a1', 2000]]);
  const controller = new TranscriptScrollController(surface, { now: clock.now });
  controller.scrollToEnd();
  clock.advance(PROGRAMMATIC_SCROLL_WINDOW_MS + 1);

  controller.releaseForUser();
  state.scrollTop -= 400;
  controller.onScroll();
  assert.equal(controller.mode, 'free');
  const readingAt = state.scrollTop;
  grow('a1', 2600);
  controller.layout();
  assert.equal(state.scrollTop, readingAt, 'a released reader is never pulled along');

  state.scrollTop = surface.scrollHeight - state.clientHeight - 2;
  controller.onScroll();
  assert.equal(controller.mode, 'follow');
});

test('our own scrolls never count as the reader scrolling away', () => {
  const clock = createClock();
  const { surface, state, grow } = createSurface([['u1', 80], ['a1', 900]]);
  const controller = new TranscriptScrollController(surface, { now: clock.now });
  controller.scrollToEnd();
  grow('a1', 400);
  // The document shrank (a disclosure collapsed): the browser clamps
  // scrollTop upward inside our programmatic window.
  state.scrollTop = surface.scrollHeight - state.clientHeight;
  controller.onScroll();
  assert.equal(controller.mode, 'follow');
});

test('a browser clamp from a shrinking row does not release an anchored turn', () => {
  const clock = createClock();
  const { surface, state, grow, append } = createSurface([['a1', 300], ['u2', 86], ['a2', 86]]);
  const controller = new TranscriptScrollController(surface, { now: clock.now });
  controller.anchorTurn('u2');
  const target = surface.rowTop('u2')! - TURN_ANCHOR_PEEK_PX;
  assert.equal(state.scrollTop, target);
  clock.advance(PROGRAMMATIC_SCROLL_WINDOW_MS + 1);

  // Both estimated rows measure smaller: the document shrinks under the
  // anchor and the browser clamps scrollTop to the new end.
  grow('u2', 54);
  grow('a2', 30);
  state.scrollTop = Math.min(state.scrollTop, surface.scrollHeight - state.clientHeight);
  controller.onScroll();
  assert.equal(controller.mode, 'anchored');
  assert.equal(state.scrollTop, surface.rowTop('u2')! - TURN_ANCHOR_PEEK_PX);

  // A real scroll away from the anchor still releases it.
  clock.advance(PROGRAMMATIC_SCROLL_WINDOW_MS + 1);
  append('a3', 2000);
  state.scrollTop += 300;
  controller.onScroll();
  assert.equal(controller.mode, 'free');
});

test('a short chat still lifts a new turn to the top in one layout pass', () => {
  const clock = createClock();
  // Content shorter than the viewport: scrollHeight is clamped to 600.
  const { surface, state } = createSurface([['u1', 75], ['a1', 85], ['u2', 54], ['a2', 39]]);
  const controller = new TranscriptScrollController(surface, { now: clock.now });
  controller.anchorTurn('u2');
  const target = surface.rowTop('u2')! - TURN_ANCHOR_PEEK_PX;
  assert.equal(state.scrollTop, target);
  assert.equal(state.spacer, target + state.clientHeight - surface.contentBottom());
});

test('taking over an anchored turn keeps its room stable instead of yanking the view', () => {
  const clock = createClock();
  const { surface, state, grow, append } = createSurface([['a1', 900], ['u2', 60], ['a2', 40]]);
  const controller = new TranscriptScrollController(surface, { now: clock.now });
  controller.anchorTurn('u2');
  const heldAt = state.scrollTop;
  const room = state.spacer;
  clock.advance(PROGRAMMATIC_SCROLL_WINDOW_MS + 1);

  controller.releaseForUser();
  assert.equal(controller.mode, 'free');
  controller.layout();
  assert.equal(state.scrollTop, heldAt);
  assert.equal(state.spacer, room, 'no room is dropped on release');

  grow('a2', 140);
  controller.layout();
  assert.equal(state.spacer, room - 100, 'the room shrinks only as content grows');
  append('a3', 5000);
  controller.layout();
  assert.equal(state.spacer, 0);
});

test('remembered positions restore by row, and fall back when the row is gone', () => {
  const clock = createClock();
  const { surface, state } = createSurface([['u1', 80], ['a1', 1400], ['u2', 60], ['a2', 1400]]);
  const controller = new TranscriptScrollController(surface, { now: clock.now });

  controller.restore({ mode: 'free', anchorKey: 'a1', anchorOffset: 250, scrollTop: 9999 });
  assert.equal(controller.mode, 'free');
  assert.equal(state.scrollTop, surface.rowTop('a1')! + 250);

  controller.restore({ mode: 'free', anchorKey: 'gone', anchorOffset: 10, scrollTop: 500 });
  assert.equal(state.scrollTop, 500);

  controller.restore({ mode: 'follow' });
  assert.equal(controller.mode, 'follow');
  assert.equal(state.scrollTop, surface.scrollHeight - state.clientHeight);

  controller.restore({ mode: 'anchored', anchorKey: 'u2', scrollTop: 100 });
  assert.equal(controller.mode, 'follow', 'a long reply already fills the anchor room');

  // An anchor whose row is gone lands on its saved offset, not the top.
  controller.restore({ mode: 'anchored', anchorKey: 'gone', scrollTop: 700 });
  assert.equal(controller.mode, 'free');
  assert.equal(state.scrollTop, 700);
});

test('first visits open at the latest turn unless it fits or is still streaming', () => {
  assert.deepEqual(
    openingTranscriptPosition({ lastUserKey: 'u9', lastUserTop: 5000, scrollHeight: 9000, clientHeight: 700, isStreaming: false }),
    { mode: 'free', anchorKey: 'u9', anchorOffset: -TURN_ANCHOR_PEEK_PX, scrollTop: 5000 - TURN_ANCHOR_PEEK_PX },
  );
  assert.deepEqual(
    openingTranscriptPosition({ lastUserKey: 'u9', lastUserTop: 8500, scrollHeight: 9000, clientHeight: 700, isStreaming: false }),
    { mode: 'follow' },
  );
  assert.deepEqual(
    openingTranscriptPosition({ lastUserKey: 'u9', lastUserTop: 5000, scrollHeight: 9000, clientHeight: 700, isStreaming: true }),
    { mode: 'follow' },
  );
  assert.deepEqual(
    openingTranscriptPosition({ lastUserKey: null, lastUserTop: null, scrollHeight: 9000, clientHeight: 700, isStreaming: false }),
    { mode: 'follow' },
  );
});

test('scroll memory keeps the most recent chats only', () => {
  clearChatScrollMemoryForTests();
  for (let index = 0; index < 55; index += 1) {
    rememberChatScroll(`chat-${index}`, { position: { mode: 'follow' }, measurements: [] });
  }
  assert.equal(recallChatScroll('chat-0'), null);
  assert.deepEqual(recallChatScroll('chat-54')?.position, { mode: 'follow' });
  // Revisiting refreshes recency.
  rememberChatScroll('chat-5', { position: { mode: 'follow' }, measurements: [] });
  rememberChatScroll('chat-extra', { position: { mode: 'follow' }, measurements: [] });
  assert.notEqual(recallChatScroll('chat-5'), null);
  forgetChatScroll('chat-5');
  assert.equal(recallChatScroll('chat-5'), null);
  clearChatScrollMemoryForTests();
});

test('a scroll gesture on a chat too short to scroll keeps following, so a growing reply is still followed', () => {
  const clock = createClock();
  const { surface, state, grow } = createSurface([['u1', 80], ['a1', 120]]);
  const controller = new TranscriptScrollController(surface, { now: clock.now });
  controller.scrollToEnd();
  clock.advance(PROGRAMMATIC_SCROLL_WINDOW_MS + 1);

  assert.equal(controller.canScroll(), false);
  controller.releaseForUser({ gesture: true });
  assert.equal(controller.mode, 'follow', 'a wheel-up that moves nothing does not stop following');
  grow('a1', 2000);
  controller.layout();
  assert.equal(state.scrollTop, surface.scrollHeight - state.clientHeight, 'the reply that outgrows the view is followed');

  // Pressing or selecting on the rows still takes over.
  const short = createSurface([['u1', 80], ['a1', 120]]);
  const pressed = new TranscriptScrollController(short.surface, { now: clock.now });
  pressed.scrollToEnd();
  pressed.releaseForUser();
  assert.equal(pressed.mode, 'free');
});

test('scrolling back down near the end resumes following; drifting up near it does not', () => {
  const clock = createClock();
  const { surface, state } = createSurface([['u1', 80], ['a1', 3000]]);
  const controller = new TranscriptScrollController(surface, { now: clock.now });
  controller.scrollToEnd();
  clock.advance(PROGRAMMATIC_SCROLL_WINDOW_MS + 1);
  const end = surface.scrollHeight - state.clientHeight;

  controller.releaseForUser({ gesture: true });
  state.scrollTop = end - 30;
  controller.onScroll();
  assert.equal(controller.mode, 'free', 'moving up into the band does not re-arm');

  state.scrollTop = end - 500;
  controller.onScroll();
  state.scrollTop = end - FOLLOW_REARM_THRESHOLD_PX + 5;
  controller.onScroll();
  assert.equal(controller.mode, 'follow', 'coming back down within the band follows again');
});

test('scroll keys count from the transcript or the page body, never from an editor or a shortcut', () => {
  const inside = { closest: () => null };
  const editor = { closest: (selector: string) => (selector.includes('contenteditable') ? {} : null) };
  const body = { closest: () => null };
  const elsewhere = { closest: () => null };
  const viewport = { contains: (node: unknown) => node === inside || node === editor };
  const doc = { body, documentElement: {} } as never;
  const key = (key: string, target: unknown, extra: Record<string, boolean> = {}) => ({
    key, target, defaultPrevented: false, isComposing: false, altKey: false, ctrlKey: false, metaKey: false, shiftKey: false, ...extra,
  }) as never;
  assert.equal(isTranscriptScrollKey(key('PageUp', inside), viewport, doc), true);
  assert.equal(isTranscriptScrollKey(key('ArrowUp', body), viewport, doc), true, 'focus left on the page body after clicking text');
  assert.equal(isTranscriptScrollKey(key('ArrowUp', body), viewport, doc, false), false, 'the page keys scroll the pane last pressed in, not this one');
  assert.equal(isTranscriptScrollKey(key('ArrowUp', editor), viewport, doc), false, 'the composer moves its caret');
  assert.equal(isTranscriptScrollKey(key('ArrowUp', elsewhere), viewport, doc), false, 'another pane');
  assert.equal(isTranscriptScrollKey(key('ArrowUp', inside, { metaKey: true }), viewport, doc), false, 'a shortcut');
  assert.equal(isTranscriptScrollKey(key('a', inside), viewport, doc), false);
});

test('what a reader opens in a message is kept across remounts, most recent messages first', () => {
  clearDisclosureMemoryForTests();
  const key = disclosureKey('ws', 'chat', 'm1');
  assert.equal(recallDisclosures(key), undefined);
  rememberDisclosures(key, { workOpen: true });
  rememberDisclosures(key, { toolPanels: new Set(['tool-1']) });
  assert.equal(recallDisclosures(key)?.workOpen, true, 'opening a tool panel keeps the Worked choice');
  assert.deepEqual([...recallDisclosures(key)!.toolPanels!], ['tool-1']);
  assert.equal(recallDisclosures(disclosureKey('ws', 'other', 'm1')), undefined, 'per chat');
  rememberDisclosures(null, { workOpen: true });
  for (let index = 0; index < 2000; index += 1) rememberDisclosures(disclosureKey('ws', 'chat', `n${index}`), { workOpen: false });
  assert.equal(recallDisclosures(key), undefined, 'the oldest messages are forgotten past the cap');
  clearDisclosureMemoryForTests();
});

test('a streaming row that outgrows the virtual height grows the rows container at once', () => {
  // Rows are absolutely positioned at their virtual offsets; the container's
  // height is the virtualizer's last measured total.
  const row = (top: number, height: number) => ({ getBoundingClientRect: () => ({ top, bottom: top + height }) });
  const container = (height: number, rowBoxes: Array<ReturnType<typeof row>>) => ({
    style: { height: `${height}px` } as { height: string },
    children: rowBoxes,
    getBoundingClientRect() {
      return { top: 100, height: Number.parseFloat(this.style.height) };
    },
  });

  // The reply grew 23px past the measured total: grow to contain it.
  const grown = container(500, [row(100, 200), row(300, 323)]);
  fitRowsContainer(grown as unknown as HTMLElement);
  assert.equal(grown.style.height, '523px');

  // Rows inside the total (or a total that includes estimated rows below)
  // are left alone, and the container never shrinks here.
  const inside = container(900, [row(100, 200), row(300, 300)]);
  fitRowsContainer(inside as unknown as HTMLElement);
  assert.equal(inside.style.height, '900px');
});
