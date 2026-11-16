import assert from 'node:assert/strict';
import test from 'node:test';
import { filterSlashSuggestions } from '../src/renderer/src/features/chat/composer/triggers.ts';

test('workspace prompts are searchable slash suggestions alongside commands and skills', () => {
  const rows = filterSlashSuggestions({ commands: [], skills: [], prompts: [
    { name: 'review', description: 'Review changes', argument_hint: 'files to review' },
  ] }, 'review');
  assert.equal(rows.length, 1);
  assert.equal(rows[0].kind, 'prompt');
  assert.equal(rows[0].id, 'review');
  assert.match(rows[0].secondary!, /files to review/);
});

test('a prompt takes precedence over a same-named skill without duplicate picks', () => {
  const rows = filterSlashSuggestions({ commands: [], skills: [{ name: 'review', description: 'Skill' }],
    prompts: [{ name: 'review', description: 'Prompt' }],
  }, '');
  assert.deepEqual(rows.map(r => r.kind), ['prompt']);
});

import { createEditor, $getRoot, $createParagraphNode, $createTextNode } from 'lexical';
import { insertPromptToken } from '../src/renderer/src/features/chat/composer/triggers.ts';

test('selecting a prompt inserts an editable slash invocation', async () => {
  const editor = createEditor({ onError: error => { throw error; } });
  let trigger;
  editor.update(() => {
    const paragraph = $createParagraphNode();
    trigger = $createTextNode('/rev');
    paragraph.append(trigger);
    $getRoot().append(paragraph);
    trigger.selectEnd();
  }, { discrete: true });
  insertPromptToken(editor, { id: 'review', primary: 'review', kind: 'prompt' }, trigger!);
  await new Promise(resolve => setImmediate(resolve));
  editor.getEditorState().read(() => assert.equal($getRoot().getTextContent(), '/review '));
});
