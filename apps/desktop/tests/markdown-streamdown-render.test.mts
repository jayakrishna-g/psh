import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { createCodePlugin } from '@streamdown/code';
import { Streamdown } from 'streamdown';

test('Streamdown table markup remains compatible with the scoped Typeset overrides', () => {
  const html = renderToStaticMarkup(
    React.createElement(
      Streamdown,
      { controls: true, mode: 'static' },
      [
        'Before',
        '',
        '| Name | Value |',
        '| --- | --- |',
        '| Alpha | 1 |',
        '',
        'After',
      ].join('\n'),
    ),
  );

  assert.match(html, /^<div class="space-y-4 whitespace-normal/);
  assert.match(
    html,
    /<div class="my-4 flex flex-col gap-2[^"]*" data-streamdown="table-wrapper">/,
  );
  assert.match(html, /class="flex items-center justify-end gap-1"/);
  assert.match(html, /class="[^"]*overflow-x-auto overflow-y-auto[^"]*"><table/);
  assert.match(html, /data-streamdown="table"/);
  assert.match(html, /<p>Before<\/p>[\s\S]*<p>After<\/p>/);
});

test('streaming blocks are direct children of the root, which the block fade-in targets', () => {
  const html = renderToStaticMarkup(
    React.createElement(
      Streamdown,
      { mode: 'streaming', isAnimating: true, className: 'cairnly-markdown cairnly-markdown-streaming' },
      ['First paragraph.', '', '- item', '', 'Second paragraph'].join('\n'),
    ),
  );

  // globals.css fades `.cairnly-markdown-streaming > *` in when inserted, so each
  // parsed block must be its own root child and plain text must not be wrapped.
  assert.match(html, /^<div class="[^"]*cairnly-markdown-streaming[^"]*"[^>]*><p>First paragraph\.<\/p><ul/);
  assert.match(html, /<\/ul><p>Second paragraph<\/p><\/div>$/);
  assert.doesNotMatch(html, /data-cairnly-stream-batch/);

});

test('Streamdown code markup keeps actions over the header and nests Shiki inside the body', () => {
  const html = renderToStaticMarkup(
    React.createElement(
      Streamdown,
      {
        mode: 'static',
        plugins: {
          code: createCodePlugin({
            themes: ['github-light', 'github-dark'],
          }),
        },
      },
      ['```text', 'const answer = 42;', '```'].join('\n'),
    ),
  );

  assert.match(
    html,
    /class="[^"]*-mt-10[^"]*"[^>]*><div[^>]*data-streamdown="code-block-actions"/,
  );
  assert.match(
    html,
    /data-streamdown="code-block-body"[^>]*><pre/,
  );
});

test('Streamdown portals Mermaid fullscreen outside virtualized message rows', () => {
  const entryPath = fileURLToPath(import.meta.resolve('streamdown'));
  const entrySource = readFileSync(entryPath, 'utf8');
  const chunkName = entrySource.match(/from'(\.\/chunk-[^']+\.js)'/)?.[1];

  assert.ok(chunkName, 'expected Streamdown entrypoint to reference its implementation chunk');

  const implementation = readFileSync(join(dirname(entryPath), chunkName), 'utf8');
  assert.match(
    implementation,
    /createPortal\([\s\S]{0,2500}fullscreen:true[\s\S]{0,1000}\),document\.body\)/,
  );
});
