import assert from 'node:assert/strict';
import test from 'node:test';

import {
  DIAGRAM_SVG_PURIFY,
  INLINE_SVG_PURIFY,
  MAX_INLINE_SVG_CHARS,
  inlineSvgMaxWidth,
  inlineSvgSource,
  isSafeSvgAttribute,
  prefixSvgIds,
} from '../src/renderer/src/features/chat/components/message-bubble/inline-svg-markup.ts';

test('a block draws only when it holds one svg element', () => {
  const svg = '<svg viewBox="0 0 10 10"><rect width="10" height="10"/></svg>';

  assert.equal(inlineSvgSource(`\n${svg}\n`), svg);
  assert.equal(inlineSvgSource(`<?xml version="1.0"?>\n<!-- made by hand -->\n${svg}`), svg);
  assert.equal(inlineSvgSource('<div><svg></svg></div>'), null);
  assert.equal(inlineSvgSource('<svg viewBox="0 0 10 10"><rect/>'), null);
  assert.equal(inlineSvgSource(''), null);
  assert.equal(inlineSvgSource(`<svg>${'x'.repeat(MAX_INLINE_SVG_CHARS)}</svg>`), null);
});

test('two blocks defining the same id do not share it', () => {
  const markup =
    '<svg><defs><marker id="arrow"/><linearGradient id=\'fade\'/></defs>' +
    '<path marker-end="url(#arrow)" fill="url(\'#fade\')"/><use href="#arrow"/><use xlink:href="#fade"/>' +
    '<rect fill="url(#elsewhere)"/></svg>';

  const prefixed = prefixSvgIds(markup, 'svg1');

  assert.match(prefixed, /id="svg1-arrow"/);
  assert.match(prefixed, /id='svg1-fade'/);
  assert.match(prefixed, /marker-end="url\(#svg1-arrow\)"/);
  assert.match(prefixed, /fill="url\('#svg1-fade'\)"/);
  assert.match(prefixed, /<use href="#svg1-arrow"\/>/);
  assert.match(prefixed, /<use xlink:href="#svg1-fade"\/>/);
  // A reference to an id the block never defined is left as it is.
  assert.match(prefixed, /fill="url\(#elsewhere\)"/);
  assert.equal(prefixSvgIds('<svg><rect/></svg>', 'svg1'), '<svg><rect/></svg>');
});

test('references stay inside the drawing', () => {
  assert.equal(isSafeSvgAttribute('href', '#arrow'), true);
  assert.equal(isSafeSvgAttribute('xlink:href', ' #arrow'), true);
  assert.equal(isSafeSvgAttribute('href', 'https://example.com/x.svg#a'), false);
  assert.equal(isSafeSvgAttribute('href', 'javascript:alert(1)'), false);
  assert.equal(isSafeSvgAttribute('fill', 'url(#grad)'), true);
  assert.equal(isSafeSvgAttribute('fill', "url( '#grad' )"), true);
  assert.equal(isSafeSvgAttribute('style', 'fill:url(https://tracker.example/p.png)'), false);
  assert.equal(isSafeSvgAttribute('filter', 'url(data:image/svg+xml;base64,AAAA)'), false);
  assert.equal(isSafeSvgAttribute('onload', 'x()'), false);
  assert.equal(isSafeSvgAttribute('fill', 'var(--chart-1)'), true);
});

test('what runs, navigates, fetches or restyles the page is never kept', () => {
  for (const tag of ['script', 'style', 'a', 'image', 'foreignObject']) {
    assert.ok(INLINE_SVG_PURIFY.FORBID_TAGS.includes(tag as never), `svg blocks drop <${tag}>`);
    assert.ok(DIAGRAM_SVG_PURIFY.FORBID_TAGS.includes(tag as never), `diagrams drop <${tag}>`);
  }
  // SMIL can rewrite an attribute after sanitizing, e.g. an href to javascript:.
  assert.ok(INLINE_SVG_PURIFY.FORBID_TAGS.includes('animate' as never));
  assert.ok(INLINE_SVG_PURIFY.FORBID_TAGS.includes('set' as never));
  // Diagrams have no reason to reference anything.
  assert.ok(DIAGRAM_SVG_PURIFY.FORBID_ATTR.includes('href' as never));
});

test('a small drawing keeps its text in scale; a wide one fills the column', () => {
  assert.equal(inlineSvgMaxWidth('0 0 240 160'), 360);
  assert.equal(inlineSvgMaxWidth('0 0 100 100'), 280);
  assert.equal(inlineSvgMaxWidth('0,0,680,420'), 1020);
  assert.equal(inlineSvgMaxWidth('0 0 0 10'), null);
  assert.equal(inlineSvgMaxWidth(null), null);
});
