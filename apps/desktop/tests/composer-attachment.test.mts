import assert from 'node:assert/strict';
import test from 'node:test';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

const { ComposerAttachment, composerAttachmentProps } = await import(
  '../src/renderer/src/features/chat/components/composer-attachment.tsx'
);

test('a tucked attachment is inset and runs under the card on the side it attaches to', () => {
  const top = composerAttachmentProps({ edge: 'top' });
  assert.equal(top['data-composer-attachment'], 'top');
  assert.equal(top['data-tucked'], '');
  assert.match(top.className, /cairnly-composer-attachment/);
  assert.match(top.className, /mx-\[1\.375rem\] -mb-6 pb-\[1\.25rem\]/);
  const bottom = composerAttachmentProps({ edge: 'bottom' });
  assert.match(bottom.className, /-mt-6 pt-\[1\.25rem\]/);
});

test('a floating attachment hangs free from the drawer slot, and tone and shadow are opt-in', () => {
  const drawer = composerAttachmentProps({ edge: 'top', tucked: false, elevated: true });
  assert.equal(drawer['data-tucked'], undefined);
  assert.equal(drawer['data-elevated'], '');
  assert.doesNotMatch(drawer.className, /-mb-6/);
  assert.equal(composerAttachmentProps({ edge: 'top' })['data-tone'], 'default');
  assert.equal(composerAttachmentProps({ edge: 'top', tone: 'error' })['data-tone'], 'error');
});

test('the component keeps its own props and adds the attachment', () => {
  const html = renderToStaticMarkup(React.createElement(ComposerAttachment, {
    edge: 'bottom', elevated: true, role: 'status', className: 'px-2', 'data-run-context-strip': '',
  } as never, 'main · 2 changes'));
  assert.match(html, /role="status"/);
  assert.match(html, /data-run-context-strip=""/);
  assert.match(html, /data-composer-attachment="bottom"/);
  assert.match(html, /class="cairnly-composer-attachment [^"]*px-2"/);
});
