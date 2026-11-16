import assert from 'node:assert/strict';
import test from 'node:test';

import {
  $createParagraphNode,
  $createTextNode,
  $getRoot,
  createEditor,
} from 'lexical';

import {
  $hasNonWhitespaceContent,
  decodeSerializedEditorStateDraft,
  encodeSerializedEditorStateDraft,
  isSerializedEditorState,
} from '../src/renderer/src/ui/lexical/editor-state.ts';

test('ordinary JSON with a root field remains user text', () => {
  const userText = '{"root":"ordinary user JSON"}';

  assert.equal(isSerializedEditorState(userText), false);
  assert.equal(decodeSerializedEditorStateDraft(userText), null);
});

test('marked Lexical draft state round-trips without content guessing', () => {
  const serializedState = '{"root":{"children":[],"type":"root","version":1}}';
  const draft = encodeSerializedEditorStateDraft(serializedState);

  assert.equal(isSerializedEditorState(draft), true);
  assert.equal(decodeSerializedEditorStateDraft(draft), serializedState);
});

test('content presence ignores whitespace and detects the first real text node', () => {
  const editor = createEditor({ namespace: 'content-presence-test' });

  const hasContent = (text: string): boolean => {
    editor.update(() => {
      const root = $getRoot();
      root.clear();
      const paragraph = $createParagraphNode();
      if (text) paragraph.append($createTextNode(text));
      root.append(paragraph);
    }, { discrete: true });

    let result = false;
    editor.getEditorState().read(() => {
      result = $hasNonWhitespaceContent();
    });
    return result;
  };

  assert.equal(hasContent(' \n\t '), false);
  assert.equal(hasContent(' \nactual content'), true);
});
