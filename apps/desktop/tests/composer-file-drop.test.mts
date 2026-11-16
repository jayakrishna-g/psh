import {
  $createParagraphNode,
  $createTextNode,
  $getRoot,
  $setSelection,
  createEditor,
  type LexicalEditor,
  type TextNode,
} from 'lexical';
import assert from 'node:assert/strict';
import test from 'node:test';

import {
  $createComposerPathNode,
  ComposerPathNode,
} from '../src/renderer/src/features/chat/composer/nodes/ComposerPathNode.tsx';
import { $insertPathChips } from '../src/renderer/src/features/chat/composer/triggers.ts';
import {
  CHAT_DRAG_MIME_TYPE,
  FILE_DRAG_MIME_TYPE,
  composerDropKind,
  isOverComposerDropZone,
  scratchpadDropKind,
} from '../src/renderer/src/features/chat/scratchpad/drag-and-drop.ts';
import { WORKSPACE_FILE_DRAG_TYPE } from '../src/renderer/src/features/files/lib/file-drag.ts';

/** One paragraph of `text`; `place` puts the caret (or clears it) before the drop. */
function editorWith(text: string, place: (node: TextNode | null) => void): LexicalEditor {
  const editor = createEditor({
    namespace: 'composer-file-drop',
    nodes: [ComposerPathNode],
    onError(error) {
      throw error;
    },
  });
  editor.update(() => {
    const paragraph = $createParagraphNode();
    const node = text ? $createTextNode(text) : null;
    if (node) paragraph.append(node);
    $getRoot().append(paragraph);
    place(node);
  }, { discrete: true });
  return editor;
}

function drop(editor: LexicalEditor, paths: string[]): number {
  let added = 0;
  editor.update(() => {
    added = $insertPathChips(paths);
  }, { discrete: true });
  return added;
}

const text = (editor: LexicalEditor) => editor.getEditorState().read(() => $getRoot().getTextContent());

test('a file dragged from the workspace tree is its own composer drop kind', () => {
  assert.equal(composerDropKind({ types: [WORKSPACE_FILE_DRAG_TYPE] }), 'workspace-files');
  assert.equal(composerDropKind({ types: [CHAT_DRAG_MIME_TYPE] }), 'conversation');
  assert.equal(composerDropKind({ types: [FILE_DRAG_MIME_TYPE] }), 'files');
  assert.equal(composerDropKind({ types: ['text/plain'] }), null);
  // It is not a Scratchpad upload, and the chat dock never takes it as a chat.
  assert.equal(scratchpadDropKind({ types: [WORKSPACE_FILE_DRAG_TYPE] }), null);
});

test('docks recognise a drag over the composer input box', () => {
  const zone = {};
  const inside = { target: { closest: (selector: string) => (selector === '[data-composer-drop-zone]' ? zone : null) } };
  assert.equal(isOverComposerDropZone(inside as unknown as Event), true);
  assert.equal(isOverComposerDropZone({ target: { closest: () => null } } as unknown as Event), false);
  // Targets without `closest` (a window, a text node) are never the composer.
  assert.equal(isOverComposerDropZone({ target: {} } as unknown as Event), false);
  assert.equal(isOverComposerDropZone({ target: null }), false);
});

test('a dropped file is mentioned at the caret like an @ pick', () => {
  const editor = editorWith('compare with', (node) => node?.select(8, 8));
  assert.equal(drop(editor, ['src/app/a.ts']), 1);
  assert.equal(text(editor), 'compare @src/app/a.ts with');
});

test('a mention dropped against a word keeps a space before it', () => {
  const editor = editorWith('Fix', (node) => node?.selectEnd());
  drop(editor, ['src/app/a.ts']);
  assert.equal(text(editor), 'Fix @src/app/a.ts ');
});

test('without a caret the mention goes at the end of the message', () => {
  const editor = editorWith('Review', () => $setSelection(null));
  drop(editor, ['README.md']);
  assert.equal(text(editor), 'Review @README.md ');

  const empty = editorWith('', () => $setSelection(null));
  drop(empty, ['README.md']);
  assert.equal(text(empty), '@README.md ');
});

test('a drop never replaces selected text', () => {
  const editor = editorWith('keep this text', (node) => node?.select(5, 9));
  drop(editor, ['src/app/a.ts']);
  assert.match(text(editor), /^keep this @src\/app\/a\.ts\s+text$/);
});

test('files the message already mentions are not mentioned twice', () => {
  const editor = editorWith('', () => undefined);
  editor.update(() => {
    const paragraph = $getRoot().getFirstChildOrThrow();
    const chip = $createComposerPathNode('src/app/a.ts');
    paragraph.append($createTextNode('See '), chip, $createTextNode(' and'));
    paragraph.selectEnd();
  }, { discrete: true });

  assert.equal(drop(editor, ['src/app/a.ts', 'src/app/b.ts', 'src/app/b.ts']), 1);
  assert.equal(text(editor), 'See @src/app/a.ts and @src/app/b.ts ');
  assert.equal(drop(editor, ['src/app/b.ts']), 0);
});
