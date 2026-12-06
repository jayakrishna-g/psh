import test from 'node:test';
import assert from 'node:assert/strict';

import { buildQuickPrompt } from '../src/quickPrompts.js';

test('buildQuickPrompt uses selection context for explain selection', () => {
  const prompt = buildQuickPrompt('explainSelection', {
    relativePath: 'src/app.ts',
    languageId: 'ts',
    selectedText: 'const answer = computeAnswer();',
    diagnostics: [],
  });

  assert.match(prompt, /Explain this code from `src\/app\.ts` clearly and practically\./);
  assert.match(prompt, /```ts/);
  assert.match(prompt, /const answer = computeAnswer\(\);/);
});

test('buildQuickPrompt includes diagnostics for fix this when there is no selection', () => {
  const prompt = buildQuickPrompt('fixThis', {
    relativePath: 'src/app.ts',
    diagnostics: ['Error at 12:4 — Missing return statement'],
  });

  assert.match(prompt, /Help me fix the issues in `src\/app\.ts`\./);
  assert.match(prompt, /Current diagnostics:/);
  assert.match(prompt, /Missing return statement/);
});

test('buildQuickPrompt keeps Ask Cairnly empty without editor context', () => {
  assert.equal(buildQuickPrompt('askCairnly', {}), '');
});
