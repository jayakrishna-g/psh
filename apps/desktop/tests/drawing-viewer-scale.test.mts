import assert from 'node:assert/strict';
import test from 'node:test';

import {
  MAX_DRAWING_SCALE,
  MAX_OPENING_SCALE,
  READING_SCALE,
  centredOffset,
  containScale,
  openingScale,
  scrollAfterZoom,
} from '../src/renderer/src/features/chat/components/message-bubble/drawing-viewer-scale.ts';

const stage = { width: 1600, height: 900 };

test('a tall drawing opens readable and scrolls; a small one opens whole', () => {
  // A five-lane sequence diagram: narrow and long, so it scrolls.
  const sequence = { width: 865, height: 2343 };
  assert.ok(containScale(sequence, stage) < 0.4);
  assert.equal(openingScale(sequence, stage), READING_SCALE);
  // A small drawing grows to fill the stage, but only so far.
  assert.equal(openingScale({ width: 600, height: 400 }, stage), MAX_OPENING_SCALE);
  assert.equal(openingScale({ width: 1000, height: 600 }, stage), 1.5);
  // A wide drawing opens at the stage's width.
  assert.equal(openingScale({ width: 3200, height: 400 }, stage), 0.5);
  // Degenerate sizes do not divide by zero.
  assert.equal(openingScale({ width: 0, height: 0 }, stage), 1);
  assert.equal(containScale({ width: 1, height: 1 }, stage), MAX_DRAWING_SCALE);
});

test('zooming keeps the point under the pointer still', () => {
  const natural = { width: 400, height: 1000 };
  const box = { width: 1000, height: 600 };
  const sized = (scale: number) => ({ width: natural.width * scale, height: natural.height * scale });
  const anchor = { x: 700, y: 300 };
  const scroll = { left: 0, top: 400 };
  const before = centredOffset(sized(2), box);
  const after = centredOffset(sized(3), box);
  const next = scrollAfterZoom(scroll, anchor, 2, 3, { before, after });

  const pointBefore = { x: (scroll.left + anchor.x - before.x) / 2, y: (scroll.top + anchor.y - before.y) / 2 };
  const pointAfter = { x: (next.left + anchor.x - after.x) / 3, y: (next.top + anchor.y - after.y) / 3 };
  assert.deepEqual(pointAfter, pointBefore);
  assert.deepEqual(centredOffset({ width: 2000, height: 100 }, box), { x: 0, y: 250 });
});
