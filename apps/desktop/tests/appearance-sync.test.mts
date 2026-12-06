import assert from 'node:assert/strict';
import test from 'node:test';

// The Pet window is its own renderer. The preferences store already follows
// other windows; the light/dark mode and the fonts live in their own storage
// keys and must follow too, or the Pet keeps the look it opened with.

const entries = new Map<string, string>();
const classes = new Set<string>();
const styles = new Map<string, string>();
const announced: string[] = [];

Object.defineProperty(globalThis, 'localStorage', {
  configurable: true,
  value: {
    getItem: (key: string) => entries.get(key) ?? null,
    setItem: (key: string, value: string) => entries.set(key, value),
    removeItem: (key: string) => entries.delete(key),
  },
});
Object.defineProperty(globalThis, 'document', {
  configurable: true,
  value: {
    documentElement: {
      dataset: {} as Record<string, string>,
      classList: {
        add: (name: string) => classes.add(name),
        remove: (name: string) => classes.delete(name),
        contains: (name: string) => classes.has(name),
        toggle: (name: string, on?: boolean) => {
          if (on ?? !classes.has(name)) classes.add(name);
          else classes.delete(name);
          return classes.has(name);
        },
      },
      style: {
        setProperty: (name: string, value: string) => styles.set(name, value),
        removeProperty: (name: string) => styles.delete(name),
      },
    },
  },
});
Object.defineProperty(globalThis, 'window', {
  configurable: true,
  value: {
    dispatchEvent: (event: Event) => {
      announced.push(event.type);
      return true;
    },
    matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }),
  },
});

Object.defineProperty(globalThis, 'requestAnimationFrame', {
  configurable: true,
  value: (callback: () => void) => { callback(); return 0; },
});

const { installAppearanceStorageSync } = await import('../src/renderer/src/lib/appearance-sync.ts');
const { APP_COLOR_MODE_APPLIED_EVENT } = await import('../src/renderer/src/lib/themes.ts');

type StorageListener = (event: { key: string | null }) => void;

function installFake() {
  let listener: StorageListener | undefined;
  const dispose = installAppearanceStorageSync({
    addEventListener: (_name: string, callback: StorageListener) => { listener = callback; },
    removeEventListener: () => { listener = undefined; },
  } as unknown as Window);
  return { fire: (key: string | null) => listener?.({ key }), dispose, attached: () => listener !== undefined };
}

test('a mode chosen in another window applies here and is announced', () => {
  const sync = installFake();
  try {
    entries.set('cairnly-desktop-theme-mode', 'dark');
    sync.fire('cairnly-desktop-theme-mode');
    assert.ok(classes.has('dark'));
    // Mermaid, Monaco and xterm repaint on this event.
    assert.equal(announced.at(-1), APP_COLOR_MODE_APPLIED_EVENT);

    entries.set('cairnly-desktop-theme-mode', 'light');
    sync.fire('cairnly-desktop-theme-mode');
    assert.ok(!classes.has('dark'));
  } finally {
    sync.dispose();
  }
  assert.equal(sync.attached(), false);
});

test('fonts chosen in another window apply here', () => {
  const sync = installFake();
  try {
    entries.set('cairnly-desktop-font-sans', 'inter-variable');
    sync.fire('cairnly-desktop-font-sans');
    assert.match(styles.get('--font-sans') ?? '', /^'Inter Variable'/);

    entries.set('cairnly-desktop-font-mono', 'fira-code');
    sync.fire('cairnly-desktop-font-mono');
    assert.match(styles.get('--font-mono') ?? '', /^'Fira Code Variable'/);
  } finally {
    sync.dispose();
  }
});

test('other keys leave this window alone', () => {
  const sync = installFake();
  try {
    const before = { classes: [...classes], styles: [...styles], announced: announced.length };
    entries.set('cairnly-desktop-theme-mode', 'dark');
    sync.fire('cairnly:renderer:preferences:v1');
    sync.fire('unrelated');
    assert.deepEqual([...classes], before.classes);
    assert.deepEqual([...styles], before.styles);
    assert.equal(announced.length, before.announced);
  } finally {
    sync.dispose();
  }
});
