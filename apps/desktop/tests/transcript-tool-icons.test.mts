import assert from 'node:assert/strict';
import test, { afterEach } from 'node:test';

import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

// The preference persists like every renderer preference; give the store the
// localStorage it would have in the window before loading it.
const values = new Map<string, string>();
Object.defineProperty(globalThis, 'localStorage', {
  configurable: true,
  value: {
    get length() { return values.size; },
    clear: () => values.clear(),
    getItem: (key: string) => values.get(key) ?? null,
    key: (index: number) => Array.from(values.keys())[index] ?? null,
    removeItem: (key: string) => { values.delete(key); },
    setItem: (key: string, value: string) => { values.set(key, value); },
  } satisfies Storage,
});

const { ToolRow } = await import('../src/renderer/src/features/chat/components/message-bubble/tool-ui/tool-row.tsx');
const { DEFAULT_TRANSCRIPT_SETTINGS, useRendererPreferencesStore } = await import(
  '../src/renderer/src/state/preferences-store.ts'
);

const STORAGE_KEY = 'cairnly:renderer:preferences:v1';

afterEach(() => {
  useRendererPreferencesStore.setState({ transcript: { ...DEFAULT_TRANSCRIPT_SETTINGS } });
});

test('a tool row leads with its verb, no icon, by default', () => {
  assert.equal(DEFAULT_TRANSCRIPT_SETTINGS.showToolIcons, false);
  const html = renderToStaticMarkup(React.createElement(ToolRow, {
    kind: 'read',
    verb: 'Read',
    target: { kind: 'path', value: '/repo/src/app.ts' },
    inFlight: false,
  }));
  assert.match(html, /data-tool-row="read"/);
  assert.match(html, />Read</);
  assert.doesNotMatch(html, /data-tool-icon/);
});

test('turning tool icons on is saved and comes back on reload', async () => {
  const store = useRendererPreferencesStore;
  store.getState().patchTranscript({ showToolIcons: true });
  assert.equal(store.getState().transcript.showToolIcons, true);
  const saved = values.get(STORAGE_KEY)!;
  assert.deepEqual(JSON.parse(saved).state.transcript, { showToolIcons: true, suggestNextPrompt: true, messageLayout: 'sides' });

  // A new window starts from the defaults (setState persists them too, so put
  // back what the first window saved), then reads the record.
  store.setState({ transcript: { ...DEFAULT_TRANSCRIPT_SETTINGS } });
  values.set(STORAGE_KEY, saved);
  await store.persist.rehydrate();
  assert.equal(store.getState().transcript.showToolIcons, true);
});

test('records from before the setting, or with a mangled value, start with icons hidden', async () => {
  const store = useRendererPreferencesStore;
  for (const transcript of [undefined, { showToolIcons: 'yes' }, null]) {
    store.setState({ transcript: { showToolIcons: true } });
    values.set(STORAGE_KEY, JSON.stringify({ version: 23, state: transcript === undefined ? {} : { transcript } }));
    await store.persist.rehydrate();
    assert.equal(store.getState().transcript.showToolIcons, false, JSON.stringify(transcript));
  }
});

test('switching next-prompt suggestions off is saved; older records start with them on', async () => {
  const store = useRendererPreferencesStore;
  store.setState({ transcript: { ...DEFAULT_TRANSCRIPT_SETTINGS } });
  store.getState().patchTranscript({ suggestNextPrompt: false });
  const saved = values.get(STORAGE_KEY)!;
  assert.equal(JSON.parse(saved).state.transcript.suggestNextPrompt, false);

  store.setState({ transcript: { ...DEFAULT_TRANSCRIPT_SETTINGS } });
  values.set(STORAGE_KEY, saved);
  await store.persist.rehydrate();
  assert.equal(store.getState().transcript.suggestNextPrompt, false);

  // A record from before the setting keeps suggestions on.
  values.set(STORAGE_KEY, JSON.stringify({ version: 26, state: { transcript: { showToolIcons: true } } }));
  await store.persist.rehydrate();
  assert.deepEqual(store.getState().transcript, { showToolIcons: true, suggestNextPrompt: true, messageLayout: 'sides' });
});
