import { $isCodeNode, CodeNode } from '@lexical/code-core';
import {
  $isListNode,
  ListItemNode,
  ListNode,
  registerList,
} from '@lexical/list';
import { CODE } from '@lexical/markdown';
import { $isHeadingNode, HeadingNode } from '@lexical/rich-text';
import {
  $createParagraphNode,
  $createTextNode,
  $getRoot,
  createEditor,
} from 'lexical';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  applyComposerBlockFormat,
  applyComposerListFormat,
} from '../src/renderer/src/features/chat/composer/plugins/ComposerFormattingToolbarPlugin.tsx';
import {
  decodeSerializedEditorStateDraft,
  readEditorMarkdown,
  readSerializedEditorDraft,
} from '../src/renderer/src/ui/lexical/editor-state.ts';

const desktopRoot = join(dirname(fileURLToPath(import.meta.url)), '..');

function source(path: string): string {
  return readFileSync(join(desktopRoot, path), 'utf8');
}

test('code action creates a real code block', () => {
  const editor = createEditor({
    namespace: 'expanded-composer-code-block-test',
    nodes: [CodeNode, HeadingNode, ListNode, ListItemNode],
    onError: (error) => { throw error; },
  });
  const unregisterList = registerList(editor);

  editor.update(() => {
    const paragraph = $createParagraphNode();
    paragraph.append($createTextNode('const answer = 42;'));
    $getRoot().append(paragraph);
    paragraph.selectEnd();
  }, { discrete: true });

  applyComposerBlockFormat(editor, 'code');
  editor.getEditorState().read(() => {
    assert.ok($isCodeNode($getRoot().getFirstChild()));
  });
  assert.equal(readEditorMarkdown(editor, [CODE]), '```\nconst answer = 42;\n```');

  unregisterList();
});

test('formatting toolbar block and list actions change the Lexical document', async () => {
  const editor = createEditor({
    namespace: 'expanded-composer-toolbar-test',
    nodes: [HeadingNode, ListNode, ListItemNode],
    onError: (error) => { throw error; },
  });
  const unregisterList = registerList(editor);

  editor.update(() => {
    const paragraph = $createParagraphNode();
    paragraph.append($createTextNode('Format me'));
    $getRoot().append(paragraph);
    paragraph.selectEnd();
  }, { discrete: true });

  applyComposerBlockFormat(editor, 'h2');
  editor.getEditorState().read(() => {
    const first = $getRoot().getFirstChild();
    assert.ok($isHeadingNode(first));
    assert.equal(first.getTag(), 'h2');
  });

  applyComposerListFormat(editor, 'bullet');
  await new Promise<void>((resolve) => setTimeout(resolve, 0));
  editor.getEditorState().read(() => {
    const first = $getRoot().getFirstChild();
    assert.ok($isListNode(first));
    assert.equal(first.getListType(), 'bullet');
  });

  applyComposerBlockFormat(editor, 'paragraph');
  editor.getEditorState().read(() => {
    assert.equal($getRoot().getFirstChild()?.getType(), 'paragraph');
  });

  unregisterList();
});

test('native draft snapshots preserve the current Lexical document', () => {
  const editor = createEditor();
  editor.update(() => {
    const paragraph = $createParagraphNode();
    paragraph.append($createTextNode('A detailed prompt'));
    $getRoot().append(paragraph);
  }, { discrete: true });

  const draft = readSerializedEditorDraft(editor);
  const serialized = decodeSerializedEditorStateDraft(draft);
  assert.ok(serialized);

  const restored = createEditor();
  restored.setEditorState(restored.parseEditorState(serialized));
  assert.equal(restored.getEditorState().read(() => $getRoot().getTextContent()), 'A detailed prompt');

  const empty = createEditor();
  assert.equal(readSerializedEditorDraft(empty), '');
});

test('expanded composer copy is localized', () => {
  const english = JSON.parse(source('../../packages/localization/renderer/en/chat.json'));
  const chinese = JSON.parse(source('../../packages/localization/renderer/zh-CN/chat.json'));

  for (const key of [
    'composer_expand',
    'composer_collapse',
    'composer_expanded_title',
    'composer_formatting_toolbar',
    'composer_format_code_block',
    'composer_format_bulleted_list',
    'composer_format_numbered_list',
  ]) {
    assert.equal(typeof english[key], 'string');
    assert.equal(typeof chinese[key], 'string');
    assert.ok(english[key].length > 0);
    assert.ok(chinese[key].length > 0);
  }
});
