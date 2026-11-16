import assert from 'node:assert/strict';
import test from 'node:test';

import {
  DEFAULT_CHAT_MODE,
  DEFAULT_APPEARANCE,
  DEFAULT_DEFAULTS,
  DEFAULT_LLM_ID,
  DEFAULT_NOTIFICATION_SETTINGS,
  migrateDefaultLlmId,
  normalizeAppearancePreference,
  useRendererPreferencesStore,
} from '../src/renderer/src/state/preferences-store.ts';

test('renderer defaults have no built-in model, so the first available one is used', () => {
  assert.equal(DEFAULT_LLM_ID, null);
  assert.equal(DEFAULT_DEFAULTS.llmId, DEFAULT_LLM_ID);
  assert.equal(useRendererPreferencesStore.getState().defaults.llmId, DEFAULT_LLM_ID);
});

test('renderer preference migration preserves explicit choices', () => {
  assert.equal(migrateDefaultLlmId(undefined), DEFAULT_LLM_ID);
  assert.equal(migrateDefaultLlmId(''), DEFAULT_LLM_ID);
  assert.equal(migrateDefaultLlmId('gpt-5.4'), 'gpt-5.4');
  assert.equal(migrateDefaultLlmId('custom-provider:model'), 'custom-provider:model');
  assert.equal(migrateDefaultLlmId(null), null);
});

test('renderer preferences preserve Auto as an explicit null model choice', () => {
  const store = useRendererPreferencesStore.getState();
  store.patchDefaults({ llmId: null });
  assert.equal(useRendererPreferencesStore.getState().defaults.llmId, null);
  useRendererPreferencesStore.getState().resetDefaults();
});

test('renderer defaults use code mode as the default entry mode', () => {
  assert.equal(DEFAULT_CHAT_MODE, 'code');
  assert.equal(DEFAULT_DEFAULTS.chatMode, DEFAULT_CHAT_MODE);
  assert.equal(useRendererPreferencesStore.getState().defaults.chatMode, DEFAULT_CHAT_MODE);
});

test('desktop notifications are enabled by default', () => {
  assert.equal(DEFAULT_NOTIFICATION_SETTINGS.desktopEnabled, true);
  assert.equal(
    useRendererPreferencesStore.getState().notifications.desktopEnabled,
    true,
  );
});

test('appearance keeps glass opacity, chat width and the composer minimize, clamped; the old grain record is dropped', () => {
  assert.deepEqual(DEFAULT_APPEARANCE, { glassOpacity: 30, chatWidth: 'comfortable', composerMinimize: true });
  assert.deepEqual(
    normalizeAppearancePreference({ glassOpacity: 140, chatWidth: 'wide', composerMinimize: false, sidebarGrain: true }),
    { glassOpacity: 100, chatWidth: 'wide', composerMinimize: false },
  );
  // Steps of 5, as T3 Code's slider, from a floor of 20.
  assert.equal(normalizeAppearancePreference({ glassOpacity: 12 }).glassOpacity, 20);
  assert.equal(normalizeAppearancePreference({ glassOpacity: 63 }).glassOpacity, 65);
  assert.deepEqual(normalizeAppearancePreference({ chatWidth: 'huge', composerMinimize: 'no' }), DEFAULT_APPEARANCE);
  assert.deepEqual(normalizeAppearancePreference(null), DEFAULT_APPEARANCE);
});

test('appearance is renderer-owned and patched a field at a time', () => {
  useRendererPreferencesStore.getState().patchAppearance({ chatWidth: 'full' });
  useRendererPreferencesStore.getState().patchAppearance({ glassOpacity: 95 });
  assert.deepEqual(useRendererPreferencesStore.getState().appearance, { glassOpacity: 95, chatWidth: 'full', composerMinimize: true });
  useRendererPreferencesStore.getState().patchAppearance(DEFAULT_APPEARANCE);
  assert.deepEqual(useRendererPreferencesStore.getState().appearance, DEFAULT_APPEARANCE);
});

test('default permission mode preserves Auto as a saved choice and can be reset', () => {
  useRendererPreferencesStore.getState().patchDefaults({ mode: 'auto' });
  assert.equal(useRendererPreferencesStore.getState().defaults.mode, 'auto');
  useRendererPreferencesStore.getState().patchDefaults({ llmId: null });
  assert.equal(useRendererPreferencesStore.getState().defaults.mode, 'auto');
  useRendererPreferencesStore.getState().resetDefaults();
  // Reset returns to the product default, which is Approve for me.
  assert.equal(useRendererPreferencesStore.getState().defaults.mode, 'auto');
});
