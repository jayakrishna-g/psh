/**
 * The Artifacts page's model: search and category filters, counts per
 * category, sort orders, date sections, and thumbnail pages.
 */

import assert from 'node:assert/strict';
import test from 'node:test';

import { artifactThumbnailPage } from '../src/renderer/src/features/artifact/artifact-kinds.ts';
import {
  categoryCounts,
  dateSections,
  inCategory,
  matchesQuery,
  sortItems,
  type LibraryItem,
} from '../src/renderer/src/features/artifact/library/library-model.ts';

function item(title: string, kind: LibraryItem['kind'], updatedAt: string, extra: Partial<LibraryItem> = {}): LibraryItem {
  return { title, kind, updatedAt, createdAt: updatedAt, searchText: [], ...extra };
}

const NOW = new Date(2026, 9, 9, 15, 0); // 9 Oct 2026, 15:00 local
const at = (days: number, hours = 0) => new Date(2026, 9, 9 - days, 12 + hours).toISOString();

test('search matches every word across the title and the other text, ignoring case', () => {
  const deck = item('Q3 Review', 'slides', at(0), { searchText: ['General 2', 'Model Y vs Model 3'] });
  assert.equal(matchesQuery(deck, ''), true);
  assert.equal(matchesQuery(deck, 'q3'), true);
  assert.equal(matchesQuery(deck, 'review  model'), true, 'words can come from different fields');
  assert.equal(matchesQuery(deck, 'review budget'), false);
});

test('categories cover their kinds and counts follow them', () => {
  const items = [
    item('Report', 'document', at(0)),
    item('Plan', 'plan', at(0)),
    item('Deck', 'slides', at(0)),
    item('Dash', 'react', at(0)),
    item('Page', 'html', at(0)),
  ];
  assert.equal(inCategory('plan', 'docs'), true);
  assert.equal(inCategory('html', 'web'), true);
  assert.equal(inCategory('poster', 'slides'), false);
  assert.deepEqual(categoryCounts(items), { all: 5, docs: 2, slides: 1, posters: 0, web: 2 });
});

test('sorting by edit time, creation time and name', () => {
  const a = item('beta', 'document', at(2), { createdAt: at(1) });
  const b = item('Alpha', 'document', at(0), { createdAt: at(5) });
  const c = item('alpha 10', 'document', at(1), { createdAt: at(0) });
  const d = item('alpha 9', 'document', at(3), { createdAt: at(3) });
  assert.deepEqual(sortItems([a, b, c, d], 'updated').map((x) => x.title), ['Alpha', 'alpha 10', 'beta', 'alpha 9']);
  assert.deepEqual(sortItems([a, b, c, d], 'created').map((x) => x.title), ['alpha 10', 'beta', 'alpha 9', 'Alpha']);
  assert.deepEqual(sortItems([a, b, c, d], 'title', 'en').map((x) => x.title), ['Alpha', 'alpha 9', 'alpha 10', 'beta']);
});

test('date sections: today, yesterday, each recent day, then each month, newest first', () => {
  const items = [
    item('a', 'document', at(0)),
    item('b', 'document', at(0, -11)),
    item('c', 'slides', at(1)),
    item('d', 'poster', at(2)),
    item('e', 'poster', at(2)),
    item('f', 'react', at(5)),
    item('g', 'document', at(20)),
    item('h', 'document', at(25)),
    item('i', 'document', at(300)),
  ];

  const sections = dateSections(items, 'updatedAt', NOW, 'en-US');

  assert.deepEqual(
    sections.map((section) => [section.relative ?? section.label, section.items.map((x) => x.title).join('')]),
    [
      ['today', 'ab'],
      ['yesterday', 'c'],
      ['Oct 7', 'de'],
      ['Oct 4', 'f'],
      ['September', 'gh'],
      ['December 2025', 'i'],
    ],
  );
  assert.equal(new Set(sections.map((section) => section.key)).size, sections.length, 'keys are unique');
});

test('thumbnails hide deck controls and keep HTML pages in standards mode', () => {
  const deck = artifactThumbnailPage('slides', 'export default [() => <div/>];', 'Deck')!;
  assert.match(deck, /<style data-cairnly-thumbnail>\.cairnly-bar,\.cairnly-notes\{display:none!important\}/);
  assert.ok(deck.indexOf('data-cairnly-thumbnail') < deck.indexOf('</head>'), 'inside the head, after the page styles');

  const bare = artifactThumbnailPage('html', '<!doctype html><p>hi</p>', 'Page')!;
  assert.ok(bare.startsWith('<!doctype html>'), 'nothing goes before the doctype');
  assert.equal(artifactThumbnailPage('document', '# Notes', 'Notes'), null);
});
