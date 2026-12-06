import assert from 'node:assert/strict';
import test from 'node:test';

import { createInstance } from 'i18next';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { initReactI18next } from 'react-i18next';
import { AnnotationIcon } from '../src/renderer/src/features/chat/annotations/annotation-icon.tsx';

import {
  isAnnotationSelectionSurfaceEvent,
  registerAnnotationHighlightRanges,
  selectAnnotationAnchorRectIndex,
  unregisterAnnotationHighlightRanges,
} from '../src/renderer/src/features/chat/annotations/annotation-utils.ts';
import { ScratchpadAttachment } from '../src/renderer/src/features/chat/scratchpad/scratchpad-attachment.tsx';
import { ScratchTypeIcon } from '../src/renderer/src/features/chat/scratchpad/scratchpad-icons.tsx';
import {
  Attachment,
  AttachmentAction,
  AttachmentActions,
  AttachmentContent,
  AttachmentDescription,
  AttachmentMedia,
  AttachmentTitle,
} from '../src/renderer/src/ui/attachment.tsx';
import { Bubble, BubbleContent } from '../src/renderer/src/ui/bubble.tsx';
import { Button } from '../src/renderer/src/ui/button.tsx';
import { InputGroup } from '../src/renderer/src/ui/input-group.tsx';
import { Message, MessageContent, MessageFooter } from '../src/renderer/src/ui/message.tsx';
await createInstance().use(initReactI18next).init({
  lng: 'en',
  resources: { en: { chat: { annotation_view_comment: 'View comment' } } },
});

test('Message and Bubble expose the shadcn conversation slots', () => {
  const html = renderToStaticMarkup(
    React.createElement(
      Message,
      { align: 'end' },
      React.createElement(
        MessageContent,
        null,
        React.createElement(
          Bubble,
          { variant: 'tinted' },
          React.createElement(BubbleContent, null, 'Hello'),
        ),
        React.createElement(MessageFooter, null, 'Just now'),
      ),
    ),
  );

  assert.match(html, /data-slot="message"/);
  assert.match(html, /data-align="end"/);
  assert.match(html, /data-slot="message-content"/);
  assert.match(html, /data-slot="bubble"/);
  assert.match(html, /data-variant="tinted"/);
  assert.match(html, /data-slot="bubble-content"/);
  assert.match(html, /data-slot="message-footer"/);
});

test('the contextual annotation action has a compact text-button size', () => {
  const html = renderToStaticMarkup(
    React.createElement(Button, { size: 'xs' }, 'Comment'),
  );

  assert.match(html, /class="[^"]*px-\[calc\(--spacing\(2\)-1px\)\][^"]*h-6[^"]*text-xs[^"]*"/);
});

test('input groups can use the surrounding popover frame without nesting borders', () => {
  const plain = renderToStaticMarkup(React.createElement(InputGroup, { variant: 'plain' }));
  const standard = renderToStaticMarkup(React.createElement(InputGroup));
  assert.match(plain, /data-variant="plain"/);
  assert.doesNotMatch(plain, /\bborder\b|\bshadow-xs\b/);
  assert.match(standard, /data-variant="default"/);
  assert.match(standard, /border border-input bg-background shadow-xs/);
});

test('Attachment exposes the shadcn file composition and upload state', () => {
  const html = renderToStaticMarkup(
    React.createElement(
      Attachment,
      { state: 'uploading', size: 'sm' },
      React.createElement(AttachmentMedia, null, 'PDF'),
      React.createElement(
        AttachmentContent,
        null,
        React.createElement(AttachmentTitle, null, 'report.pdf'),
        React.createElement(AttachmentDescription, null, 'Uploading · 64%'),
      ),
    ),
  );

  assert.match(html, /data-slot="attachment"/);
  assert.match(html, /data-state="uploading"/);
  assert.match(html, /data-size="sm"/);
  assert.match(html, /data-slot="attachment-media"/);
  assert.match(html, /data-slot="attachment-title"/);
  assert.match(html, /data-slot="attachment-description"/);
});

test('annotation attachments and controls share one annotation icon', () => {
  assert.equal(
    renderToStaticMarkup(React.createElement(ScratchTypeIcon, { scratchType: 'annotation', 'aria-hidden': true })),
    renderToStaticMarkup(React.createElement(AnnotationIcon, { 'aria-hidden': true })),
  );
});

test('Scratchpad folder attachments render as local folders', () => {
  const html = renderToStaticMarkup(
    React.createElement(ScratchpadAttachment, {
      reference: {
        type: 'scratch_ref',
        scratchType: 'folder',
        refId: 'ref_folder1234',
        token: 'scratch:folder:ref_folder1234',
        providerId: 'local',
        displayName: 'Research',
        target: {
          kind: 'local_path',
          canonicalPath: '/Users/test/Research',
        },
      },
      size: 'xs',
    }),
  );

  assert.match(html, /Research/);
  assert.match(html, /Local folder/);
});

test('Scratchpad image attachments render a compact thumbnail with an icon fallback', () => {
  const html = renderToStaticMarkup(
    React.createElement(ScratchpadAttachment, {
      reference: {
        type: 'scratch_ref',
        scratchType: 'file',
        refId: 'ref_abcdefgh',
        token: 'scratch:file:ref_abcdefgh',
        providerId: 'local',
        displayName: 'diagram.png',
        target: {
          kind: 'local_content',
          contentId: 'sha256:abc',
          mediaType: 'image/png',
          sizeBytes: 4,
          sha256: 'a'.repeat(64),
        },
      },
      thumbnailSrc: 'data:image/png;base64,iVBORw0KGgo=',
      size: 'xs',
    }),
  );

  assert.match(html, /data-slot="attachment-media"[^>]*data-variant="thumbnail"/);
  assert.match(html, /<img src="data:image\/png;base64,iVBORw0KGgo="/);
  assert.match(html, /diagram\.png/);
});

test('completed Scratchpad attachments expose an accessible open trigger', () => {
  const html = renderToStaticMarkup(
    React.createElement(ScratchpadAttachment, {
      reference: {
        type: 'scratch_ref',
        scratchType: 'file',
        refId: 'ref_abcdefgh',
        token: 'scratch:file:ref_abcdefgh',
        providerId: 'local',
        displayName: 'report.pdf',
        target: {
          kind: 'local_content',
          contentId: 'sha256:abc',
          mediaType: 'application/pdf',
          sizeBytes: 4,
          sha256: 'a'.repeat(64),
        },
      },
      onOpen: () => {},
    }),
  );

  assert.match(html, /data-slot="attachment-trigger"/);
  assert.match(html, /aria-label="Open report\.pdf"/);
});

for (const state of ['done', 'uploading', 'error'] as const) {
  test(`compact ${state} attachments preserve details and action targets`, () => {
    const description = state === 'done' ? 'PDF · 12 KB' : state === 'uploading'
      ? 'Uploading · 64%'
      : 'Upload failed. Try again.';
    const html = renderToStaticMarkup(
      React.createElement(ScratchpadAttachment, {
        reference: {
          type: 'scratch_ref',
          scratchType: 'file',
          refId: 'ref_compact1234',
          token: 'scratch:file:ref_compact1234',
          providerId: 'local',
          displayName: 'Quarterly report.pdf',
          target: {
            kind: 'local_content',
            contentId: 'sha256:compact',
            mediaType: 'application/pdf',
            sizeBytes: 12_288,
            sha256: 'a'.repeat(64),
          },
        },
        state,
        description,
        className: 'max-w-52',
        actions: React.createElement(
          AttachmentActions,
          null,
          React.createElement(AttachmentAction, { 'aria-label': 'Remove report' }, '×'),
        ),
      }),
    );

    assert.match(html, /data-size="xs"/);
    assert.match(html, /class="[^"]*min-h-8[^"]*flex-nowrap[^"]*max-w-52/);
    assert.match(html, /title="Quarterly report\.pdf\n/);
    assert.doesNotMatch(html, /title="scratch:/);
    assert.ok(html.includes(description));
    const descriptionClass = html.match(/data-slot="attachment-description" class="([^"]*)"/)?.[1];
    assert.equal(descriptionClass?.includes('sr-only'), state === 'done');
    const action = html.match(/<button[^>]*data-slot="attachment-action"[^>]*>/)?.[0] ?? '';
    assert.match(action, /class="[^"]*size-6/);
    assert.match(action, /aria-label="Remove report"/);
  });
}

for (const inComposer of [false, true]) {
  test(`Scratchpad annotations in ${inComposer ? 'the composer' : 'messages'} do not open a side panel`, () => {
    const html = renderToStaticMarkup(
      React.createElement(ScratchpadAttachment, {
        reference: {
          type: 'scratch_ref',
          scratchType: 'annotation',
          refId: 'ref_annotation1',
          token: 'scratch:annotation:ref_annotation1',
          providerId: 'annotation',
          displayName: 'Comment on app.ts',
          target: {
            kind: 'local_content',
            contentId: 'sha256:annotation',
            mediaType: 'text/markdown',
            sizeBytes: 120,
            sha256: 'b'.repeat(64),
          },
          annotation: {
            comment: 'Rename this API.',
            target: {
              kind: 'file',
              path: 'src/app.ts',
              revision: 'sha256:revision',
              startLine: 4,
              endLine: 7,
            },
            quoteSha256: 'c'.repeat(64),
            quotePreview: 'oldApi()',
          },
        },
        size: 'xs',
        showAnnotationPreview: inComposer,
        onOpen: () => {},
        actions: inComposer
          ? React.createElement(
            AttachmentActions,
            null,
            React.createElement(AttachmentAction, { 'aria-label': 'Remove comment' }, 'Remove'),
          )
          : undefined,
      }),
    );

    assert.match(html, /Comment on app\.ts/);
    assert.match(html, /Comment on src\/app\.ts/);
    assert.doesNotMatch(html, /aria-label="Open /);
    if (inComposer) {
      assert.match(html, /data-annotation-chip-trigger/);
      assert.match(html, /aria-label="View comment: Comment on app\.ts"/);
      assert.match(html, /aria-haspopup="dialog"/);
      assert.match(html, /aria-label="Remove comment"/);
    } else {
      assert.doesNotMatch(html, /data-slot="attachment-trigger"/);
      assert.doesNotMatch(html, /data-annotation-chip-trigger/);
    }
  });
}

test('message annotation actions anchor to the selected line nearest the pointer', () => {
  const rects = [
    { left: 100, right: 360, top: 100, bottom: 120, width: 260, height: 20 },
    { left: 100, right: 340, top: 124, bottom: 144, width: 240, height: 20 },
    { left: 100, right: 180, top: 148, bottom: 168, width: 80, height: 20 },
  ];

  assert.equal(selectAnnotationAnchorRectIndex(rects, { x: 155, y: 158 }), 2);
  assert.equal(selectAnnotationAnchorRectIndex(rects, { x: 220, y: 110 }), 0);
  assert.equal(selectAnnotationAnchorRectIndex(rects), 2);
  assert.equal(selectAnnotationAnchorRectIndex([
    { left: 0, right: 0, top: 0, bottom: 0, width: 0, height: 0 },
  ]), -1);
});

test('portalled comment-editor events do not replace the underlying text selection', () => {
  const insideTarget = {} as EventTarget;
  const portalledTarget = {} as EventTarget;
  const selectionSurface = {
    contains: (target: Node | null) => target === insideTarget,
  };

  assert.equal(isAnnotationSelectionSurfaceEvent(selectionSurface, insideTarget), true);
  assert.equal(isAnnotationSelectionSurfaceEvent(selectionSurface, portalledTarget), false);
  assert.equal(isAnnotationSelectionSurfaceEvent(null, insideTarget), false);
});

test('submitted annotation ranges remain highlighted across mounted surfaces', () => {
  const cssDescriptor = Object.getOwnPropertyDescriptor(globalThis, 'CSS');
  const highlightDescriptor = Object.getOwnPropertyDescriptor(globalThis, 'Highlight');
  const highlights = new Map<string, { ranges: unknown[] }>();
  const firstOwner = {};
  const secondOwner = {};
  const firstRange = { id: 'first' } as unknown as Range;
  const secondRange = { id: 'second' } as unknown as Range;

  class TestHighlight {
    ranges: unknown[];

    constructor(...ranges: unknown[]) {
      this.ranges = ranges;
    }
  }

  Object.defineProperty(globalThis, 'CSS', {
    configurable: true,
    value: { highlights },
  });
  Object.defineProperty(globalThis, 'Highlight', {
    configurable: true,
    value: TestHighlight,
  });

  try {
    assert.equal(registerAnnotationHighlightRanges(firstOwner, [firstRange]), true);
    assert.deepEqual(highlights.get('cairnly-annotation')?.ranges, [firstRange]);

    assert.equal(registerAnnotationHighlightRanges(secondOwner, [secondRange]), true);
    assert.deepEqual(
      highlights.get('cairnly-annotation')?.ranges,
      [firstRange, secondRange],
    );

    unregisterAnnotationHighlightRanges(firstOwner);
    assert.deepEqual(highlights.get('cairnly-annotation')?.ranges, [secondRange]);
  } finally {
    unregisterAnnotationHighlightRanges(firstOwner);
    unregisterAnnotationHighlightRanges(secondOwner);
    if (cssDescriptor) Object.defineProperty(globalThis, 'CSS', cssDescriptor);
    else Reflect.deleteProperty(globalThis, 'CSS');
    if (highlightDescriptor) Object.defineProperty(globalThis, 'Highlight', highlightDescriptor);
    else Reflect.deleteProperty(globalThis, 'Highlight');
  }
});
