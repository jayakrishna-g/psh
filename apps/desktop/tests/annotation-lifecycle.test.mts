import assert from 'node:assert/strict';
import test from 'node:test';

import type { ComposerScratchReference } from '../src/renderer/src/features/chat/composer/nodes/ComposerScratchRefNode.tsx';
import {
  applyAnnotationLifecycleEvent,
  retainAnnotationReference,
  type RetainedAnnotationReference,
} from '../src/renderer/src/features/chat/annotations/annotation-lifecycle.ts';

function annotationReference(refId: string, comment: string): ComposerScratchReference {
  return {
    draftId: 'draft_12345678',
    ref: {
      type: 'scratch_ref',
      scratchType: 'annotation',
      refId,
      token: `scratch:annotation:${refId}`,
      providerId: 'annotation',
      displayName: 'Comment',
      target: {
        kind: 'local_content',
        contentId: `content_${refId}`,
        mediaType: 'text/markdown',
        sizeBytes: 12,
        sha256: 'a'.repeat(64),
      },
      annotation: {
        comment,
        target: {
          kind: 'message',
          chatId: 'chat_12345678',
          messageId: 'message_12345678',
          role: 'assistant',
          selectionStart: 0,
          selectionEnd: 4,
        },
        quoteSha256: 'b'.repeat(64),
        quotePreview: 'text',
      },
    },
  };
}

function retained(
  reference: ComposerScratchReference,
): RetainedAnnotationReference & { label: string } {
  return {
    reference,
    comment: reference.ref.annotation!.comment,
    present: true,
    label: reference.ref.refId,
  };
}

test('idempotent staging retains one highlight per draft and reference identity', () => {
  const first = retained(annotationReference('ref_aaaaaaaa', 'First'));
  const refreshed = { ...first, label: 'refreshed range' };
  const otherDraft = { ...first, reference: { ...first.reference, draftId: 'draft_87654321' } };
  let records = retainAnnotationReference([first], refreshed);
  assert.deepEqual(records, [refreshed]);
  records = retainAnnotationReference(records, otherDraft);
  assert.equal(records.length, 2);
  assert.equal(records[0]?.label, 'refreshed range');
});

test('removing one annotation reference hides only its matching highlight', () => {
  const first = annotationReference('ref_aaaaaaaa', 'First');
  const second = annotationReference('ref_bbbbbbbb', 'Second');

  const result = applyAnnotationLifecycleEvent(
    [retained(first), retained(second)],
    { type: 'presence', reference: first, present: false },
  );

  assert.deepEqual(result.map(({ label, present }) => ({ label, present })), [
    { label: 'ref_aaaaaaaa', present: false },
    { label: 'ref_bbbbbbbb', present: true },
  ]);
});

test('editing an annotation swaps its staged identity and visible comment', () => {
  const original = annotationReference('ref_aaaaaaaa', 'Original');
  const replacement = annotationReference('ref_cccccccc', 'Updated');

  const result = applyAnnotationLifecycleEvent(
    [retained(original)],
    { type: 'replacement', previous: original, replacement },
  );

  const visible = result.filter((record) => record.present);
  assert.equal(visible.length, 1);
  assert.equal(visible[0]?.reference.ref.refId, 'ref_cccccccc');
  assert.equal(visible[0]?.comment, 'Updated');
});

test('undo and redo of an edit restore the matching annotation comment and highlight', () => {
  const original = annotationReference('ref_aaaaaaaa', 'Original');
  const replacement = annotationReference('ref_cccccccc', 'Updated');
  let records = applyAnnotationLifecycleEvent(
    [retained(original)],
    { type: 'replacement', previous: original, replacement },
  );
  records = applyAnnotationLifecycleEvent(records, {
    type: 'presence', reference: replacement, present: false,
  });
  records = applyAnnotationLifecycleEvent(records, {
    type: 'presence', reference: original, present: true,
  });
  assert.deepEqual(records.filter((record) => record.present).map((record) => record.comment), ['Original']);

  records = applyAnnotationLifecycleEvent(records, {
    type: 'presence', reference: original, present: false,
  });
  records = applyAnnotationLifecycleEvent(records, {
    type: 'presence', reference: replacement, present: true,
  });
  assert.deepEqual(records.filter((record) => record.present).map((record) => record.comment), ['Updated']);
});

test('editing back to an existing immutable annotation does not duplicate its highlight', () => {
  const original = annotationReference('ref_aaaaaaaa', 'Original');
  const replacement = annotationReference('ref_cccccccc', 'Updated');
  let records = applyAnnotationLifecycleEvent(
    [retained(original)],
    { type: 'replacement', previous: original, replacement },
  );
  records = applyAnnotationLifecycleEvent(records, {
    type: 'replacement', previous: replacement, replacement: original,
  });
  assert.equal(records.length, 2);
  assert.deepEqual(records.filter((record) => record.present).map((record) => record.comment), ['Original']);
});
