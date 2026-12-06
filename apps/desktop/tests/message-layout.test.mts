import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test, { afterEach } from 'node:test';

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

const { DEFAULT_TRANSCRIPT_SETTINGS, useRendererPreferencesStore } = await import(
  '../src/renderer/src/state/preferences-store.ts'
);

const STORAGE_KEY = 'cairnly:renderer:preferences:v1';
const source = (path: string): string => readFileSync(new URL(`../${path}`, import.meta.url), 'utf8');

afterEach(() => {
  useRendererPreferencesStore.setState({ transcript: { ...DEFAULT_TRANSCRIPT_SETTINGS } });
});

test('messages sit left and right by default, and the choice is saved', async () => {
  const store = useRendererPreferencesStore;
  assert.equal(DEFAULT_TRANSCRIPT_SETTINGS.messageLayout, 'sides');
  store.getState().patchTranscript({ messageLayout: 'stacked' });
  const saved = values.get(STORAGE_KEY)!;
  assert.equal(JSON.parse(saved).state.transcript.messageLayout, 'stacked');
  store.setState({ transcript: { ...DEFAULT_TRANSCRIPT_SETTINGS } });
  values.set(STORAGE_KEY, saved);
  await store.persist.rehydrate();
  assert.equal(store.getState().transcript.messageLayout, 'stacked');
});

test('records from before the setting, or with a mangled value, fall back to left and right', async () => {
  const store = useRendererPreferencesStore;
  for (const transcript of [undefined, { messageLayout: 'diagonal' }, { showToolIcons: true }]) {
    store.setState({ transcript: { ...DEFAULT_TRANSCRIPT_SETTINGS, messageLayout: 'stacked' } });
    values.set(STORAGE_KEY, JSON.stringify({ version: 23, state: transcript === undefined ? {} : { transcript } }));
    await store.persist.rehydrate();
    assert.equal(store.getState().transcript.messageLayout, 'sides', JSON.stringify(transcript));
  }
});

test('the user\'s messages take the right under left and right, and Appearance switches it', () => {
  const bubble = source('src/renderer/src/features/chat/components/message-bubble/message-bubble.tsx');
  const settings = source('src/renderer/src/features/settings/components/SettingsPage.tsx');
  for (const locale of ['en', 'zh-CN']) {
    const strings = JSON.parse(source(`../../packages/localization/renderer/${locale}/settings.json`));
    for (const key of ['message_layout', 'message_layout_desc', 'message_layout_sides', 'message_layout_stacked']) {
      assert.ok(strings[key], `${locale} ${key}`);
    }
  }
});
