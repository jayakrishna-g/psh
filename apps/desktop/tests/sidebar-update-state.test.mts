import assert from 'node:assert/strict';
import test from 'node:test';

import {
  normalizeSidebarUpdatePercent,
  sidebarUpdateAction,
} from '../src/renderer/src/features/updates/sidebar-update-state.ts';

test('sidebar maps every updater state to its available action', () => {
  assert.equal(sidebarUpdateAction('idle'), 'check');
  assert.equal(sidebarUpdateAction('checking'), 'none');
  assert.equal(sidebarUpdateAction('available'), 'none');
  assert.equal(sidebarUpdateAction('downloading'), 'none');
  assert.equal(sidebarUpdateAction('ready'), 'restart');
  assert.equal(sidebarUpdateAction('not_available'), 'check');
  assert.equal(sidebarUpdateAction('error'), 'retry');
});

test('sidebar progress is rounded and bounded', () => {
  assert.equal(normalizeSidebarUpdatePercent(null), null);
  assert.equal(normalizeSidebarUpdatePercent(Number.NaN), null);
  assert.equal(normalizeSidebarUpdatePercent(-1), 0);
  assert.equal(normalizeSidebarUpdatePercent(42.6), 43);
  assert.equal(normalizeSidebarUpdatePercent(101), 100);
});
