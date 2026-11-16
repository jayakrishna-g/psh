import assert from 'node:assert/strict';
import test from 'node:test';

import pierreDark from '@pierre/theme/pierre-dark';
import { monacoRulesFromTextMate } from '../src/renderer/src/features/files/lib/monaco-syntax.ts';

const ruleFor = (rules: ReturnType<typeof monacoRulesFromTextMate>, token: string) =>
  rules.find((rule) => rule.token === token);

test('Monarch tokens take the colour of the TextMate scope they stand for', () => {
  const rules = monacoRulesFromTextMate({
    tokenColors: [
      { scope: 'comment', settings: { foreground: '#777777', fontStyle: 'italic' } },
      { scope: ['keyword', 'storage.type'], settings: { foreground: '#ff0000' } },
      { scope: 'keyword.control', settings: { foreground: '#00ff00' } },
      { scope: 'string, constant.other.symbol', settings: { foreground: '#0000ff' } },
      { scope: 'entity.name.type', settings: { foreground: '#aa00aa' } },
      { scope: 'meta.tag string', settings: { foreground: '#123456' } },
    ],
  });

  assert.deepEqual(ruleFor(rules, 'comment'), { token: 'comment', foreground: '777777', fontStyle: 'italic' });
  // The longest matching selector wins: keyword.control over keyword.
  assert.equal(ruleFor(rules, 'keyword')?.foreground, '00ff00');
  // Comma-separated selectors count, and a doc comment falls back to comment.
  assert.equal(ruleFor(rules, 'string')?.foreground, '0000ff');
  assert.equal(ruleFor(rules, 'comment.doc')?.foreground, '777777');
  assert.equal(ruleFor(rules, 'type.identifier')?.foreground, 'aa00aa');
  // A descendant selector needs a scope stack Monaco has not got; it is skipped.
  assert.equal(ruleFor(rules, 'attribute.value')?.foreground, '0000ff');
  // A regexp is a string unless the theme says otherwise, as in VS Code.
  assert.equal(ruleFor(rules, 'regexp')?.foreground, '0000ff');
  // A token the theme does not colour gets no rule, so the base theme's applies.
  assert.equal(ruleFor(rules, 'tag'), undefined);
});

test("Pierre's dark theme colours the editor's main tokens as chat code blocks are", () => {
  const rules = monacoRulesFromTextMate(pierreDark);

  assert.equal(ruleFor(rules, 'comment')?.foreground, '737373');
  assert.equal(ruleFor(rules, 'keyword')?.foreground, 'ff678d');
  assert.equal(ruleFor(rules, 'string')?.foreground, '5ecc71');
  assert.equal(ruleFor(rules, 'number')?.foreground, '68cdf2');
  assert.equal(ruleFor(rules, 'type.identifier')?.foreground, 'd568ea');
});
