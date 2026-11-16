import assert from 'node:assert/strict';
import test from 'node:test';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

import { mrState } from '../src/renderer/src/shell/mr-state.ts';
import { MrBadge } from '../src/renderer/src/shell/SidebarMrBadge.tsx';

test("a chat row's MR reads as T3's badge: the state's glyph, then the number", () => {
  const html = renderToStaticMarkup(createElement(MrBadge, { iid: 982, state: 'open', title: 'T3 follow-ups', label: 'MR !982, open' }));
  assert.match(html, /data-chat-row-mr="open"/);
  assert.match(html, /lucide-git-pull-request-arrow/);
  assert.match(html, /text-success-foreground/);
  assert.match(html, /<span aria-hidden="true">982<\/span>/);
  // The state is in the glyph's colour; assistive tech hears it in words.
  assert.match(html, /<span class="sr-only">MR !982, open<\/span>/);
  assert.match(html, /title="!982 T3 follow-ups"/);
});

test('GitLab states map onto the four the badge draws', () => {
  assert.equal(mrState('opened', false), 'open');
  assert.equal(mrState('opened', true), 'draft');
  assert.equal(mrState('merged', false), 'merged');
  assert.equal(mrState('closed', false), 'closed');
  assert.equal(mrState('locked', false), 'closed');
});

test('each state has its own glyph', () => {
  const glyphs = (['open', 'draft', 'merged', 'closed', 'linked'] as const).map((state) =>
    renderToStaticMarkup(createElement(MrBadge, { iid: 1, state, label: 'MR !1' })).match(/lucide-([a-z-]+)/)?.[1]);
  assert.deepEqual(glyphs, ['git-pull-request-arrow', 'git-pull-request-draft', 'git-merge', 'git-pull-request-closed', 'git-pull-request-arrow']);
});

test('an MR whose state this device has not read claims none: the muted glyph', () => {
  const html = renderToStaticMarkup(createElement(MrBadge, { iid: 123, state: 'linked', label: 'MR !123' }));
  assert.match(html, /text-sidebar-muted-foreground size-3|size-3 shrink-0 text-sidebar-muted-foreground/);
  assert.doesNotMatch(html, /text-success-foreground/);
});
