import assert from 'node:assert/strict';
import test from 'node:test';

const storage = new Map<string, string>();
Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: {
  getItem: (key: string) => storage.get(key) ?? null,
  setItem: (key: string, value: string) => storage.set(key, value),
  removeItem: (key: string) => storage.delete(key),
} });
const cache = await import('../src/renderer/src/features/chat/lib/harness-composer-cache.ts');

const model = {
  id: 'model',
  name: 'Model',
  category: 'model',
  type: 'select' as const,
  current_value: 'fast',
  choices: [{ value: 'fast', name: 'Fast' }, { value: 'deep', name: 'Deep' }],
};
const fastMode = { id: 'fast', name: 'Fast mode', type: 'boolean' as const, current_value: false, choices: [] };

test('a new chat draws the agent\'s last settings with its own picks', () => {
  assert.equal(cache.rememberedHarnessOptions('codex', {}), undefined);
  cache.rememberHarnessOptions('codex', [model, fastMode]);
  const drawn = cache.rememberedHarnessOptions('codex', { model: 'deep', fast: true });
  assert.deepEqual(drawn?.map((option) => option.current_value), ['deep', true]);
  // Another agent's settings are its own.
  assert.equal(cache.rememberedHarnessOptions('claude', {}), undefined);
});

test('a pick the agent no longer offers keeps the remembered value', () => {
  cache.rememberHarnessOptions('codex', [model, fastMode]);
  const drawn = cache.rememberedHarnessOptions('codex', { model: 'gone', fast: 'yes' });
  assert.deepEqual(drawn?.map((option) => option.current_value), ['fast', false]);
});

test('settings and commands are remembered apart, and unreadable storage is no cache', () => {
  cache.rememberHarnessCommands('codex', [{ name: 'review', description: 'Review the diff' }]);
  assert.equal(cache.rememberedHarnessOptions('codex', {})?.length, 2);
  assert.deepEqual(cache.rememberedHarnessCommands('codex')?.map((command) => command.name), ['review']);
  storage.set('cairnly:composer:harness-controls:v1', '{not json');
  assert.equal(cache.rememberedHarnessOptions('codex', {}), undefined);
  assert.equal(cache.rememberedHarnessCommands('codex'), undefined);
});
