import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import type { StructuredMessage } from 'cairnly-runtime-bindings/structured';
import {
  AWAY_MS,
  buildTimeDividers,
  timeDividerLabel,
} from '../src/renderer/src/features/chat/components/chat-shell/time-dividers.tsx';

const desktopRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
// Local times, so day boundaries don't depend on the machine's zone.
const at = (month: number, day: number, hour: number, minute = 0) =>
  new Date(2026, month - 1, day, hour, minute).getTime();
const message = (id: string, role: StructuredMessage['role'], time?: number) =>
  ({ id, role, content: id, contentParts: [], ...(time ? { createdAt: new Date(time).toISOString() } : {}) }) as StructuredMessage;

test('the transcript shows the day, and the time after the user was away', () => {
  const dividers = buildTimeDividers([
    message('u1', 'user', at(10, 12, 9, 0)),
    message('a1', 'assistant', at(10, 12, 9, 2)),
    message('u2', 'user', at(10, 12, 9, 10)), // a quick follow-up
    message('a2', 'assistant', at(10, 12, 9, 12)),
    message('u3', 'user', at(10, 12, 9, 12) + AWAY_MS), // back after half an hour
    message('a3', 'assistant', at(10, 12, 23, 50)),
    message('u4', 'user', at(10, 13, 0, 5)), // a new day, minutes later
  ]);

  assert.deepEqual([...dividers.entries()].map(([id, divider]) => [id, divider.kind]), [
    ['u1', 'day'],
    ['u3', 'time'],
    ['u4', 'day'],
  ]);
  // A message still being sent is now.
  const sending = buildTimeDividers([message('u1', 'user', at(10, 12, 9)), message('u2', 'user')], at(10, 13, 8));
  assert.equal(sending.get('u2')?.kind, 'day');
});

test('today reads "Today", other days the full date, and a gap the time of day', () => {
  const now = at(10, 15, 15);
  const label = (kind: 'day' | 'time', time: number, locale = 'en-US') =>
    timeDividerLabel({ kind, at: time }, locale, 'Today', now);

  assert.equal(label('day', at(10, 15, 8)), 'Today');
  assert.equal(label('day', at(10, 14, 22)), 'October 14, 2026');
  assert.equal(label('day', new Date(2025, 11, 31, 10).getTime()), 'December 31, 2025');
  assert.equal(label('day', at(10, 9, 9), 'zh-CN'), '2026年10月9日');
  assert.equal(label('time', at(10, 15, 14, 5)), '2:05 PM');
  for (const locale of ['en', 'zh-CN']) {
    const strings = JSON.parse(readFileSync(resolve(desktopRoot, `../../packages/localization/renderer/${locale}/chat.json`), 'utf8'));
    assert.ok(strings.transcript_today, locale);
  }
});
