import assert from 'node:assert/strict';
import test from 'node:test';
import {
  $createParagraphNode,
  $createTextNode,
  $getNodeByKey,
  $getRoot,
  $isTextNode,
  createEditor,
  type EditorState,
} from 'lexical';

import {
  HISTORY_NAVIGATION_UPDATE_TAG,
  readHistoryNavigationContext,
  resolveHistoryNavigation,
  shouldResetHistoryNavigation,
} from '../src/renderer/src/ui/lexical/history-navigation.ts';

function editorStateWithCaret(text: string, offset: number): EditorState {
  const editor = createEditor({
    namespace: `history-navigation-${text.length}-${offset}`,
    onError: (error) => {
      throw error;
    },
  });
  editor.update(
    () => {
      const paragraph = $createParagraphNode();
      $getRoot().clear().append(paragraph);
      if (text.length === 0) {
        paragraph.select(0, 0);
        return;
      }
      const textNode = $createTextNode(text);
      paragraph.append(textNode);
      textNode.select(offset, offset);
    },
    { discrete: true },
  );
  return editor.getEditorState();
}

test('arrow keys keep native multiline caret movement before recalling history', () => {
  assert.deepEqual(
    resolveHistoryNavigation({
      direction: 'up',
      cursor: null,
      historyLength: 3,
      atBoundary: false,
      draftEmpty: false,
    }),
    { type: 'none', cursor: null },
  );

  assert.deepEqual(
    resolveHistoryNavigation({
      direction: 'up',
      cursor: null,
      historyLength: 3,
      atBoundary: true,
      draftEmpty: true,
    }),
    { type: 'show-history', cursor: 2, historyIndex: 2 },
  );
});

test('a non-empty draft keeps native caret navigation even at a reported boundary', () => {
  assert.deepEqual(
    resolveHistoryNavigation({
      direction: 'up',
      cursor: null,
      historyLength: 3,
      atBoundary: true,
      draftEmpty: false,
    }),
    { type: 'none', cursor: null },
  );
});

test('history boundaries are read synchronously from the Lexical document', () => {
  assert.deepEqual(
    readHistoryNavigationContext(editorStateWithCaret('first\nsecond', 8), 'up'),
    { atBoundary: false, draftEmpty: false },
  );
  assert.deepEqual(
    readHistoryNavigationContext(editorStateWithCaret('first\nsecond', 0), 'up'),
    { atBoundary: true, draftEmpty: false },
  );
  assert.deepEqual(
    readHistoryNavigationContext(editorStateWithCaret('first\nsecond', 12), 'down'),
    { atBoundary: true, draftEmpty: false },
  );
  assert.deepEqual(
    readHistoryNavigationContext(editorStateWithCaret('', 0), 'up'),
    { atBoundary: true, draftEmpty: true },
  );
});

test('history mode resets only for real non-history content updates', () => {
  const editor = createEditor({
    namespace: 'history-navigation-update-classification',
    onError: (error) => {
      throw error;
    },
  });
  let textKey = '';
  editor.update(
    () => {
      const textNode = $createTextNode('recalled prompt');
      textKey = textNode.getKey();
      $getRoot().clear().append($createParagraphNode().append(textNode));
      textNode.selectEnd();
    },
    { discrete: true },
  );

  const resetDecisions: boolean[] = [];
  const unregister = editor.registerUpdateListener((payload) => {
    resetDecisions.push(shouldResetHistoryNavigation(payload));
  });

  editor.update(
    () => {
      const textNode = $getNodeByKey(textKey);
      if ($isTextNode(textNode)) textNode.selectStart();
    },
    { discrete: true },
  );
  editor.update(
    () => {
      const textNode = $getNodeByKey(textKey);
      if ($isTextNode(textNode)) textNode.setTextContent('edited prompt');
    },
    { discrete: true },
  );
  editor.update(
    () => {
      const textNode = $getNodeByKey(textKey);
      if ($isTextNode(textNode)) {
        textNode.setTextContent('another recalled prompt');
      }
    },
    { discrete: true, tag: HISTORY_NAVIGATION_UPDATE_TAG },
  );
  unregister();

  assert.ok(textKey);
  assert.deepEqual(resetDecisions, [false, true, false]);
});

test('history entries only advance after their own top or bottom boundary is reached', () => {
  assert.deepEqual(
    resolveHistoryNavigation({
      direction: 'up',
      cursor: 2,
      historyLength: 3,
      atBoundary: false,
      draftEmpty: false,
    }),
    { type: 'none', cursor: 2 },
  );
  assert.deepEqual(
    resolveHistoryNavigation({
      direction: 'up',
      cursor: 2,
      historyLength: 3,
      atBoundary: true,
      draftEmpty: false,
    }),
    { type: 'show-history', cursor: 1, historyIndex: 1 },
  );

  assert.deepEqual(
    resolveHistoryNavigation({
      direction: 'down',
      cursor: 1,
      historyLength: 3,
      atBoundary: false,
      draftEmpty: false,
    }),
    { type: 'none', cursor: 1 },
  );
  assert.deepEqual(
    resolveHistoryNavigation({
      direction: 'down',
      cursor: 1,
      historyLength: 3,
      atBoundary: true,
      draftEmpty: false,
    }),
    { type: 'show-history', cursor: 2, historyIndex: 2 },
  );
  assert.deepEqual(
    resolveHistoryNavigation({
      direction: 'down',
      cursor: 2,
      historyLength: 3,
      atBoundary: true,
      draftEmpty: false,
    }),
    { type: 'restore-draft', cursor: null },
  );
});
