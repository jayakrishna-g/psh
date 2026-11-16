import { Virtualizer } from '@tanstack/virtual-core';
import assert from 'node:assert/strict';
import test from 'node:test';

import {
  INITIAL_SCROLL_MIN_FRAMES,
  INITIAL_SCROLL_STABLE_FRAMES,
  scheduleInitialScrollToEnd,
  shouldAdjustVirtualScrollForSizeChange,
} from '../src/renderer/src/features/chat/components/chat-shell/chat-scroll-behavior.ts';

test('initial chat scroll follows virtual measurements until the real end settles', () => {
  const frames: FrameRequestCallback[] = [];
  const viewport = {
    clientHeight: 918,
    scrollHeight: 1_244,
    scrollTop: 0,
  };
  let scrollCalls = 0;
  let settledCalls = 0;

  scheduleInitialScrollToEnd({
    getViewport: () => viewport,
    scrollToEnd: () => {
      scrollCalls += 1;
      viewport.scrollTop = viewport.scrollHeight - viewport.clientHeight;
    },
    onSettled: () => {
      settledCalls += 1;
    },
    requestFrame: (callback) => {
      frames.push(callback);
      return frames.length;
    },
    cancelFrame: () => undefined,
  });

  const runFrame = () => {
    const callback = frames.shift();
    assert.ok(callback);
    callback(performance.now());
  };

  runFrame();
  assert.equal(viewport.scrollTop, 326);
  assert.equal(settledCalls, 0);

  // The real markdown/tool measurements arrive after the first estimated
  // landing. The controller must retarget the larger end rather than treating
  // the initial estimate as complete.
  viewport.scrollHeight = 7_704;
  for (let index = 1; index < INITIAL_SCROLL_MIN_FRAMES; index += 1) {
    runFrame();
  }
  while (settledCalls === 0) runFrame();

  assert.equal(viewport.scrollTop, 6_786);
  assert.ok(scrollCalls >= INITIAL_SCROLL_MIN_FRAMES);
  assert.ok(scrollCalls >= INITIAL_SCROLL_STABLE_FRAMES + 1);
  assert.equal(settledCalls, 1);
  assert.equal(frames.length, 0);
});

test('completion returns to the transcript end without virtualizer scroll-up compensation', () => {

  assert.equal(shouldAdjustVirtualScrollForSizeChange({
    isStreamingRow: true,
    itemStart: 240,
    scrollOffset: 300,
    scrollDirection: 'forward',
  }), false);
  assert.equal(shouldAdjustVirtualScrollForSizeChange({
    isStreamingRow: false,
    isCompletingRow: true,
    itemStart: 240,
    scrollOffset: 300,
    scrollDirection: 'forward',
  }), false);
  assert.equal(shouldAdjustVirtualScrollForSizeChange({
    isStreamingRow: false,
    isCompletingRow: true,
    itemStart: 340,
    scrollOffset: 300,
    scrollDirection: 'forward',
  }), false);
  assert.equal(shouldAdjustVirtualScrollForSizeChange({
    isStreamingRow: false,
    isCompletingRow: true,
    itemStart: 240,
    scrollOffset: 300,
    scrollDirection: 'backward',
  }), false);

  // Preserve TanStack's normal compensation for settled rows that resize
  // above the reader, but never fight an explicit upward scroll.
  assert.equal(shouldAdjustVirtualScrollForSizeChange({
    isStreamingRow: false,
    itemStart: 240,
    scrollOffset: 300,
    scrollDirection: 'forward',
  }), true);
  assert.equal(shouldAdjustVirtualScrollForSizeChange({
    isStreamingRow: false,
    itemStart: 340,
    scrollOffset: 300,
    scrollDirection: 'forward',
  }), false);
  assert.equal(shouldAdjustVirtualScrollForSizeChange({
    isStreamingRow: false,
    itemStart: 240,
    scrollOffset: 300,
    scrollDirection: 'backward',
  }), false);
  // Earlier turns paged in above arrive with estimated heights while the
  // reader scrolls up to them: they compensate even then, or the rows being
  // read would jump by each estimate's error.
  assert.equal(shouldAdjustVirtualScrollForSizeChange({
    isStreamingRow: false,
    isPagedInRow: true,
    itemStart: 240,
    scrollOffset: 300,
    scrollDirection: 'backward',
  }), true);
  assert.equal(shouldAdjustVirtualScrollForSizeChange({
    isStreamingRow: false,
    isPagedInRow: true,
    itemStart: 340,
    scrollOffset: 300,
    scrollDirection: 'backward',
  }), false);
});

test('TanStack suppresses active growth and completion collapse adjustments', () => {
  const makeVirtualizer = (adjustments: number[]) => {
    const items = [
      { index: 0, key: 'assistant', start: 0, size: 100, end: 100, lane: 0 },
      { index: 1, key: 'user', start: 100, size: 100, end: 200, lane: 0 },
    ];
    const virtualizer = new Virtualizer<HTMLDivElement, HTMLElement>({
      count: items.length,
      getScrollElement: () => null,
      estimateSize: () => 100,
      scrollToFn: (_offset, options) => adjustments.push(options.adjustments ?? 0),
      observeElementRect: () => undefined,
      observeElementOffset: () => undefined,
      getItemKey: (index) => items[index]?.key ?? index,
      initialRect: { width: 500, height: 200 },
      initialMeasurementsCache: items,
    });
    virtualizer.scrollOffset = 150;
    virtualizer.scrollDirection = 'forward';
    virtualizer.getVirtualItems();
    return virtualizer;
  };

  const defaultAdjustments: number[] = [];
  makeVirtualizer(defaultAdjustments).resizeItem(0, 120);
  assert.deepEqual(defaultAdjustments, [20]);

  const lockedAdjustments: number[] = [];
  const lockedVirtualizer = makeVirtualizer(lockedAdjustments);
  lockedVirtualizer.shouldAdjustScrollPositionOnItemSizeChange = (item, _delta, instance) =>
    shouldAdjustVirtualScrollForSizeChange({
      isStreamingRow: item.key === 'assistant',
      itemStart: item.start,
      scrollOffset: instance.scrollOffset ?? 0,
      scrollDirection: instance.scrollDirection,
    });
  lockedVirtualizer.resizeItem(0, 120);
  assert.deepEqual(lockedAdjustments, []);

  const completionAdjustments: number[] = [];
  const completionVirtualizer = makeVirtualizer(completionAdjustments);
  completionVirtualizer.shouldAdjustScrollPositionOnItemSizeChange = (item, _delta, instance) =>
    shouldAdjustVirtualScrollForSizeChange({
      isStreamingRow: false,
      isCompletingRow: item.key === 'assistant',
      itemStart: item.start,
      scrollOffset: instance.scrollOffset ?? 0,
      scrollDirection: instance.scrollDirection,
    });
  completionVirtualizer.resizeItem(0, 20);
  assert.deepEqual(completionAdjustments, []);
});
