import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

const source = (path: string) => readFileSync(new URL(`../${path}`, import.meta.url), 'utf8');

test('a wrapped New Chat rail keeps the send button beside its last row', () => {
  const globals = source('src/renderer/src/globals.css');
  const rule = (selector: string) =>
    globals.match(new RegExp(`\\.cairnly-chat-composer-frame \\[${selector}\\] \\{([^}]*)\\}`))?.[1] ?? '';

  assert.match(rule('data-composer-input-actions'), /align-self: end;/);
  assert.match(rule('data-composer-lower-controls'), /align-self: end;/);
  // As tall as the action buttons, so a single row stays centred on them.
  assert.match(rule('data-composer-lower-controls'), /min-height: 2\.4375rem;/);
});

test("the composer's buttons share one shape, and New Chat spaces them as one row", () => {
  const composer = source('src/renderer/src/features/chat/components/chat-input-composer.tsx');
  const globals = source('src/renderer/src/globals.css');
  const rule = (selector: string) =>
    globals.match(new RegExp(`\\.cairnly-chat-composer-frame${selector} \\{([^}]*)\\}`))?.[1] ?? '';

  // Add and send are 28px circles; Tools & Skills is an item of the + menu.
  const add = composer.slice(composer.lastIndexOf('<Button', composer.indexOf('data-composer-add-menu')), composer.indexOf('data-composer-add-menu'));
  // The rail's tools button sits as close to the input actions as they sit to each other.
  assert.match(rule(''), /column-gap: 0\.25rem;/);
  assert.match(rule(' \\[data-composer-lower-controls\\]'), /padding: 0\.25rem 0 0\.4375rem 0\.5rem;/);
  assert.match(rule(' \\[data-composer-input-actions\\]'), /gap: 0\.25rem;/);
});
