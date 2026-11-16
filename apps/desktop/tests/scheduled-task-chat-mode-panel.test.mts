import assert from 'node:assert/strict';
import test from 'node:test';

import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

import { RunChatFact } from '../src/renderer/src/features/scheduled-tasks/components/ScheduledTaskDetail.tsx';
import type { ChatMode } from '../src/renderer/src/features/scheduled-tasks/types.ts';

function render(mode: ChatMode): string {
  return renderToStaticMarkup(React.createElement(RunChatFact, { mode }));
}

test('the panel names where a task runs and what that means', () => {
  const same = render('same');
  assert.match(same, /Runs in/);
  assert.match(same, /Same chat/);
  // The consequence, not just the name: this mode is the one that can skip.
  assert.match(same, /skips its turn/);

  const branch = render('branch');
  assert.match(branch, /Branch/);
  assert.match(branch, /copy of the previous run/);
  assert.match(branch, /leaves it unchanged/);

  const fresh = render('new');
  assert.match(fresh, /New chat/);
  assert.match(fresh, /fresh chat per run/);
});

test('each mode explains only itself', () => {
  // One line per mode: three explanations stacked would contradict each other.
  const same = render('same');
  assert.doesNotMatch(same, /leaves it unchanged/);
  assert.doesNotMatch(same, /fresh chat per run/);

  const branch = render('branch');
  assert.doesNotMatch(branch, /skips its turn/);
  assert.doesNotMatch(branch, /fresh chat per run/);
});
