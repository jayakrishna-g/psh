import assert from "node:assert/strict";
import test from "node:test";

const entries = new Map<string, string>();
Object.defineProperty(globalThis, "localStorage", {
  configurable: true,
  value: {
    getItem: (key: string) => entries.get(key) ?? null,
    setItem: (key: string, value: string) => entries.set(key, value),
    removeItem: (key: string) => entries.delete(key),
  },
});
const key = "cairnly:renderer:preferences:v1";
const { useRendererPreferencesStore: store, installRendererPreferenceStorageSync } =
  await import("../src/renderer/src/state/preferences-store.ts");

test("shortcut-only display persists without disabling the mascot or losing its position", async () => {
  store.getState().patchDesktopPet({ enabled: true, displayMode: 'shortcut', position: { x: 0.2, y: 0.8 } });
  await store.persist.rehydrate();
  assert.equal(store.getState().desktopPet.displayMode, 'shortcut');
  assert.equal(store.getState().desktopPet.enabled, true);
  assert.deepEqual(store.getState().desktopPet.position, { x: 0.2, y: 0.8 });
  store.getState().patchDesktopPet({ displayMode: 'always' });
});

test("legacy and invalid display modes preserve mascot opt-out and use shortcut-only", async () => {
  for (const displayMode of [undefined, 'invalid', null]) {
    entries.set(key, JSON.stringify({ version: 19, state: { desktopPet: { enabled: false, displayMode } } }));
    await store.persist.rehydrate();
    assert.equal(store.getState().desktopPet.displayMode, 'shortcut');
    assert.equal(store.getState().desktopPet.enabled, false);
  }
});

test("Pet is on but waits for its shortcut by default", async () => {
  const { DEFAULT_DESKTOP_PET } = await import("../src/renderer/src/features/desktop-pet/pet-model.ts");
  assert.equal(DEFAULT_DESKTOP_PET.enabled, true);
  assert.equal(DEFAULT_DESKTOP_PET.displayMode, 'shortcut');
});

test("records from before the shortcut default move to it once, and a later always-show choice sticks", async () => {
  // Always-show was the default every earlier record carried, chosen or not.
  entries.set(key, JSON.stringify({
    version: 21,
    state: { desktopPet: { enabled: true, displayMode: 'always', position: { x: 0.2, y: 0.3 } } },
  }));
  await store.persist.rehydrate();
  assert.equal(store.getState().desktopPet.displayMode, 'shortcut');
  assert.equal(store.getState().desktopPet.enabled, true, 'the Pet stays on');
  assert.deepEqual(store.getState().desktopPet.position, { x: 0.2, y: 0.3 });

  store.getState().patchDesktopPet({ displayMode: 'always' });
  await store.persist.rehydrate();
  assert.equal(store.getState().desktopPet.displayMode, 'always');
});

test("pet settings round-trip without replacing other preferences", async () => {
  store.getState().patchNotifications({ desktopEnabled: false });
  store.getState().patchDesktopPet({
    enabled: false,
    displayMode: 'always',
    roaming: false,
    position: { x: 0.3, y: 0.7 },
  });
  const saved = JSON.parse(entries.get(key)!);
  assert.equal(saved.version, store.persist.getOptions().version);
  assert.equal(saved.state.notifications.desktopEnabled, false);
  assert.deepEqual(saved.state.desktopPet, {
    animations: true,
    enabled: false,
    displayMode: 'always',
    roaming: false,
    petKey: 'cairnling',
    position: { x: 0.3, y: 0.7 },
  });
  await store.persist.rehydrate();
  assert.deepEqual(store.getState().desktopPet, saved.state.desktopPet);
});

test("version 17 and corrupt pet records migrate without losing existing defaults", async () => {
  for (const desktopPet of [undefined, { position: { x: "bad", y: NaN } }]) {
    entries.set(
      key,
      JSON.stringify({
        version: 17,
        state: {
          defaults: { llmId: "custom-model" },
          language: "zh-CN",
          desktopPet,
        },
      }),
    );
    await store.persist.rehydrate();
    assert.equal(store.getState().defaults.llmId, "custom-model");
    assert.equal(store.getState().language, "zh-CN");
    assert.deepEqual(store.getState().desktopPet, {
      animations: true,
      enabled: true,
      displayMode: 'shortcut',
      roaming: true,
      petKey: 'cairnling',
      position: { x: 1, y: 1 },
    });
  }
});

test("animation-off persists and does not discard the roaming preference or position", async () => {
  store.getState().patchDesktopPet({
    animations: false,
    roaming: true,
    position: { x: 0.4, y: 0.6 },
  });
  await store.persist.rehydrate();
  assert.equal(store.getState().desktopPet.animations, false);
  assert.equal(store.getState().desktopPet.roaming, true);
  assert.deepEqual(store.getState().desktopPet.position, { x: 0.4, y: 0.6 });
});

test("another window changing pet visibility updates this renderer", async () => {
  let listener: ((event: { key: string; newValue: string | null }) => void) | undefined;
  const dispose = installRendererPreferenceStorageSync({
    addEventListener: (_name: string, callback: typeof listener) => { listener = callback; },
    removeEventListener: () => { listener = undefined; },
  });
  try {
    const saved = JSON.parse(entries.get(key)!);
    saved.state.desktopPet.enabled = false;
    saved.state.desktopPet.displayMode = 'shortcut';
    entries.set(key, JSON.stringify(saved));
    listener?.({ key, newValue: entries.get(key)! });
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(store.getState().desktopPet.enabled, false);
    assert.equal(store.getState().desktopPet.displayMode, 'shortcut');
    listener?.({ key: 'unrelated', newValue: null });
    assert.equal(store.getState().desktopPet.enabled, false);
  } finally {
    dispose();
  }
  assert.equal(listener, undefined);
});
