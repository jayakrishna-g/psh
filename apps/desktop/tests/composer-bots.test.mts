import assert from 'node:assert/strict';
import test from 'node:test';
import { $createParagraphNode, $getRoot, createEditor } from 'lexical';
import {
  ComposerBotNode,
  $createComposerBotNode,
} from '../src/renderer/src/features/chat/composer/nodes/ComposerBotNode.tsx';
import { filterBotSuggestions } from '../src/renderer/src/features/chat/composer/triggers.ts';

const bots = [
  {
    id: 'iron',
    name: 'IRON',
    description: 'Diagnoses infrastructure and job failures.',
  },
  { id: 'helper', name: 'Helper', description: 'Answers platform questions.' },
];

test('bot mentions search by purpose and preserve stable identity through draft restore', () => {
  assert.deepEqual(
    filterBotSuggestions(bots, 'job failures').map((item) => item.bot?.id),
    ['iron'],
  );
  assert.deepEqual(
    filterBotSuggestions(bots, 'bot:iron').map((item) => item.bot?.id),
    ['iron'],
  );
  assert.equal(filterBotSuggestions(bots, 'bot').length, 2);
  assert.equal(filterBotSuggestions(bots, 'not-found').length, 0);
  const editor = createEditor({
    namespace: 'bots',
    nodes: [ComposerBotNode],
    onError: (error) => {
      throw error;
    },
  });
  editor.update(
    () =>
      $getRoot().append(
        $createParagraphNode().append($createComposerBotNode('iron', 'IRON')),
      ),
    { discrete: true },
  );
  assert.equal(
    editor.getEditorState().read(() => $getRoot().getTextContent()),
    '@bot:iron',
  );
  const saved = JSON.stringify(editor.getEditorState().toJSON());
  assert.ok(saved.includes('IRON'));
  editor.setEditorState(editor.parseEditorState(saved));
  assert.equal(
    editor.getEditorState().read(() => $getRoot().getTextContent()),
    '@bot:iron',
  );
});
