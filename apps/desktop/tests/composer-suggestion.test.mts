import {
  $createParagraphNode,
  $createTextNode,
  $getRoot,
  $getSelection,
  $isRangeSelection,
  KEY_TAB_COMMAND,
  createEditor,
} from 'lexical';
import assert from 'node:assert/strict';
import test from 'node:test';
import type { StructuredMessage } from 'cairnly-runtime-bindings/structured';

import { latestReplyMessageId } from '../src/renderer/src/features/chat/components/message-bubble/assistant-message-layout.ts';
import {
  $createComposerScratchPendingNode,
  ComposerScratchPendingNode,
} from '../src/renderer/src/features/chat/composer/nodes/ComposerScratchPendingNode.tsx';
import { DEFAULT_TRANSCRIPT_SETTINGS } from '../src/renderer/src/state/preferences-store.ts';
import { $isEmptyDocument } from '../src/renderer/src/ui/lexical/editor-state.ts';
import { registerAcceptSuggestion } from '../src/renderer/src/ui/lexical/plugins/AcceptSuggestionPlugin.tsx';

function editorWith(text: string) {
  const editor = createEditor({
    namespace: 'composer-suggestion',
    onError: (error) => {
      throw error;
    },
  });
  editor.update(
    () => {
      const paragraph = $createParagraphNode();
      if (text) paragraph.append($createTextNode(text));
      $getRoot().clear().append(paragraph);
    },
    { discrete: true },
  );
  return editor;
}

function pressTab(editor: ReturnType<typeof createEditor>, shiftKey = false) {
  let prevented = false;
  const event = { shiftKey, preventDefault: () => { prevented = true; } } as unknown as KeyboardEvent;
  const handled = editor.dispatchCommand(KEY_TAB_COMMAND, event);
  const text = editor.read(() => $getRoot().getTextContent());
  return { handled, prevented, text };
}

test('Tab fills an empty composer with the suggested prompt', () => {
  const editor = editorWith('');
  registerAcceptSuggestion(editor, { suggestion: 'Run the full test suite', transformers: [] });

  assert.deepEqual(pressTab(editor), { handled: true, prevented: true, text: 'Run the full test suite' });
  // The caret ends up after the text, so typing continues the request.
  editor.read(() => {
    const selection = $getSelection();
    assert.ok($isRangeSelection(selection) && selection.isCollapsed());
    assert.equal(selection.anchor.offset, 'Run the full test suite'.length);
  });
});

test('Tab leaves a draft, Shift+Tab, and an open picker alone', () => {
  const draft = editorWith('my own question');
  registerAcceptSuggestion(draft, { suggestion: 'Run the tests', transformers: [] });
  assert.deepEqual(pressTab(draft), { handled: false, prevented: false, text: 'my own question' });

  const empty = editorWith('');
  registerAcceptSuggestion(empty, { suggestion: 'Run the tests', transformers: [] });
  assert.deepEqual(pressTab(empty, true), { handled: false, prevented: false, text: '' });

  const picking = editorWith('');
  registerAcceptSuggestion(picking, { suggestion: 'Run the tests', transformers: [], shouldDefer: () => true });
  assert.equal(pressTab(picking).handled, false);
});

test('only an empty paragraph counts as an empty composer', () => {
  assert.equal(editorWith('').read($isEmptyDocument), true);
  assert.equal(editorWith(' ').read($isEmptyDocument), false);
  assert.equal(editorWith('x').read($isEmptyDocument), false);
});

test('an attachment still uploading is content, so Tab leaves it in place', () => {
  const editor = createEditor({
    namespace: 'composer-suggestion',
    nodes: [ComposerScratchPendingNode],
    onError: (error) => {
      throw error;
    },
  });
  editor.update(
    () => {
      const paragraph = $createParagraphNode().append($createComposerScratchPendingNode('upload-12345678', 'shot.png'));
      $getRoot().clear().append(paragraph);
    },
    { discrete: true },
  );
  assert.equal(editor.read($isEmptyDocument), false);
  registerAcceptSuggestion(editor, { suggestion: 'Run the tests', transformers: [] });

  assert.deepEqual(pressTab(editor), { handled: false, prevented: false, text: '' });
  assert.equal(editor.read(() => $getRoot().getFirstChild()?.getChildrenSize()), 1);
});

test('a suggestion follows the newest reply until the user writes again', () => {
  const user = { id: 'u', role: 'user', content: 'fix it', contentParts: [] } as StructuredMessage;
  const reply = { id: 'asst-1', messageId: 'a-1', role: 'assistant', content: 'Fixed.', contentParts: [] } as StructuredMessage;
  const notice = { id: 's', role: 'status', content: 'Conversation compacted', contentParts: [] } as StructuredMessage;

  assert.equal(latestReplyMessageId([user, reply]), 'a-1');
  assert.equal(latestReplyMessageId([user, reply, notice]), 'a-1');
  assert.equal(latestReplyMessageId([user, reply, user]), null, 'a newer prompt waits for its reply');
  // A reply still streaming has no server id yet.
  assert.equal(latestReplyMessageId([user, { ...reply, messageId: undefined }]), null);
  assert.equal(latestReplyMessageId([]), null);
});

test('suggestions are on by default, with a switch under Customization', () => {
  assert.equal(DEFAULT_TRANSCRIPT_SETTINGS.suggestNextPrompt, true);
});
