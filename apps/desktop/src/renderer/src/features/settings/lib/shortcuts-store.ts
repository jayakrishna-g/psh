/**
 * Shortcut store — typed registry of keyboard bindings.
 *
 * Bindings persist through Zustand. Commands bind via `useShortcut(actionId,
 * handler)`. Settings UI edits via `setShortcut`.
 */

import { useCallback, useEffect } from 'react';
import { create } from 'zustand';
import { createJSONStorage, persist } from 'zustand/middleware';

export type ActionId =
  | 'sidebar.toggle'
  | 'terminal.toggle'
  | 'git.toggle'
  | 'files.toggle'
  | 'dock.toggle'
  | 'palette.open'
  | 'palette.files'
  | 'palette.commands'
  | 'chat.new'
  | 'chat.switch'
  | 'history.back'
  | 'history.forward'
  | 'space.next'
  | 'space.previous';

export type KeyBinding = {
  key: string;
  meta?: boolean;
  ctrl?: boolean;
  shift?: boolean;
  alt?: boolean;
};

export type ShortcutMap = Record<ActionId, KeyBinding>;

const IS_MAC = typeof navigator !== 'undefined' && navigator.platform.toLowerCase().includes('mac');

/** Cmd on macOS, Ctrl elsewhere. */
export function primaryModifier(isMac: boolean): Pick<KeyBinding, 'meta' | 'ctrl'> {
  return isMac ? { meta: true } : { ctrl: true };
}

export const PRIMARY_MODIFIER = primaryModifier(IS_MAC);

/**
 * The defaults follow VS Code's, which many people using this know by heart:
 * Cmd on macOS and Ctrl elsewhere, and Ctrl on every platform where VS Code
 * keeps it (the terminal, source control, switching between tabs).
 */
export function defaultShortcutsFor(isMac: boolean): ShortcutMap {
  const primary = primaryModifier(isMac);
  return {
    // View: Toggle Primary Side Bar.
    'sidebar.toggle': { key: 'b', ...primary },
    // View: Toggle Terminal, ⌃` on macOS too.
    'terminal.toggle': { key: '`', ctrl: true },
    // View: Show Source Control, ⌃⇧G on macOS too.
    'git.toggle': { key: 'g', ctrl: true, shift: true },
    // View: Show Explorer.
    'files.toggle': { key: 'e', ...primary, shift: true },
    // View: Toggle Panel, for the chat's side panel.
    'dock.toggle': { key: 'j', ...primary },
    'palette.open': { key: 'k', ...primary },
    // Go to File.
    'palette.files': { key: 'p', ...primary },
    // Show All Commands.
    'palette.commands': { key: 'p', ...primary, shift: true },
    // As New File opens a new editor.
    'chat.new': { key: 'n', ...primary },
    // As Ctrl+Tab switches editors: Cmd+Tab is the macOS app switcher.
    'chat.switch': { key: 'Tab', ctrl: true },
    'space.next': { key: 'ArrowRight', ...primary, alt: true },
    'space.previous': { key: 'ArrowLeft', ...primary, alt: true },
    // Go Back and Go Forward: ⌃- and ⌃⇧- on macOS, Alt+← and Alt+→ elsewhere.
    'history.back': isMac ? { key: '-', ctrl: true } : { key: 'ArrowLeft', alt: true },
    'history.forward': isMac ? { key: '_', ctrl: true, shift: true } : { key: 'ArrowRight', alt: true },
  };
}

export const DEFAULT_SHORTCUTS: ShortcutMap = defaultShortcutsFor(IS_MAC);

/**
 * The defaults before version 2, which bound several actions to Cmd alone:
 * the Windows key on Windows, which keeps most of those for itself.
 */
function versionOneDefaultsFor(isMac: boolean): Partial<ShortcutMap> {
  const primary = primaryModifier(isMac);
  return {
    'sidebar.toggle': { key: 'b', meta: true },
    'terminal.toggle': { key: '`', meta: true },
    'git.toggle': { key: 'g', meta: true, shift: true },
    'palette.open': { key: 'k', ...primary },
    'palette.files': { key: 'p', ...primary },
    'palette.commands': { key: 'p', ...primary, shift: true },
    'chat.new': { key: 'n', meta: true },
    'chat.switch': { key: 'Tab', ctrl: true },
    'space.next': { key: 'Tab', ctrl: true },
    'space.previous': { key: 'Tab', ctrl: true, shift: true },
    'history.back': { key: '[', meta: true },
    'history.forward': { key: ']', meta: true },
  };
}

export function bindingsEqual(a: unknown, b: KeyBinding): boolean {
  if (!a || typeof a !== 'object') return false;
  const binding = a as Partial<KeyBinding>;
  return (
    typeof binding.key === 'string' &&
    binding.key.toLowerCase() === b.key.toLowerCase() &&
    !!binding.meta === !!b.meta &&
    !!binding.ctrl === !!b.ctrl &&
    !!binding.shift === !!b.shift &&
    !!binding.alt === !!b.alt
  );
}

/**
 * Brings a saved map up to the current defaults: a binding still on an older
 * default takes the new one, and a binding the user chose stays theirs.
 */
export function migrateShortcutMap(
  map: unknown,
  fromVersion: number,
  isMac: boolean = IS_MAC,
): Partial<ShortcutMap> {
  const saved = map && typeof map === 'object' ? map as Partial<Record<ActionId, unknown>> : {};
  if (fromVersion >= 3) return saved as Partial<ShortcutMap>;
  // Version 2 existed on both branches: master had already migrated platform
  // defaults, while Spaces had only moved its own bindings off Ctrl+Tab.
  const spacesVersionTwo = fromVersion === 2 &&
    (saved['space.next'] !== undefined || saved['space.previous'] !== undefined);
  if (fromVersion === 2 && !spacesVersionTwo) return saved as Partial<ShortcutMap>;
  const previous = versionOneDefaultsFor(isMac);
  const current = defaultShortcutsFor(isMac);
  const next = { ...saved } as Partial<ShortcutMap>;
  for (const id of Object.keys(current) as ActionId[]) {
    if (fromVersion === 2 && (id === 'space.next' || id === 'space.previous')) continue;
    if (saved[id] === undefined || (previous[id] !== undefined && bindingsEqual(saved[id], previous[id]!))) next[id] = current[id];
  }
  return next;
}

export const ACTION_LABEL_KEYS: Record<ActionId, string> = {
  'sidebar.toggle': 'shortcut_sidebar_toggle',
  'terminal.toggle': 'shortcut_terminal_toggle',
  'git.toggle': 'shortcut_git_toggle',
  'files.toggle': 'shortcut_files_toggle',
  'dock.toggle': 'shortcut_dock_toggle',
  'palette.open': 'shortcut_palette_open',
  'palette.files': 'shortcut_palette_files',
  'palette.commands': 'shortcut_palette_commands',
  'chat.new': 'shortcut_chat_new',
  'chat.switch': 'shortcut_chat_switch',
  'history.back': 'shortcut_history_back',
  'history.forward': 'shortcut_history_forward',
  'space.next': 'shortcut_space_next',
  'space.previous': 'shortcut_space_previous',
};

type ShortcutsState = {
  map: ShortcutMap;
  set: (id: ActionId, binding: KeyBinding) => void;
  reset: (id: ActionId) => void;
  resetAll: () => void;
};

function normalizeBinding(value: unknown, fallback: KeyBinding): KeyBinding {
  if (!value || typeof value !== 'object') return fallback;
  const parsed = value as Partial<KeyBinding>;
  if (typeof parsed.key !== 'string' || parsed.key.length === 0) return fallback;
  return {
    key: parsed.key,
    meta: Boolean(parsed.meta),
    ctrl: Boolean(parsed.ctrl),
    shift: Boolean(parsed.shift),
    alt: Boolean(parsed.alt),
  };
}

function normalizeMap(value: unknown): ShortcutMap {
  const parsed = value && typeof value === 'object' ? value as Partial<ShortcutMap> : {};
  return Object.fromEntries(
    (Object.keys(DEFAULT_SHORTCUTS) as ActionId[]).map((id) => [id, normalizeBinding(parsed[id], DEFAULT_SHORTCUTS[id])]),
  ) as ShortcutMap;
}

const useShortcutsStore = create<ShortcutsState>()(
  persist(
    (set) => ({
      map: { ...DEFAULT_SHORTCUTS },
      set: (id, binding) =>
        set((current) => ({
          map: { ...current.map, [id]: normalizeBinding(binding, DEFAULT_SHORTCUTS[id]) },
        })),
      reset: (id) =>
        set((current) => ({
          map: { ...current.map, [id]: DEFAULT_SHORTCUTS[id] },
        })),
      resetAll: () => set({ map: { ...DEFAULT_SHORTCUTS } }),
    }),
    {
      name: 'cairnly:renderer:shortcuts:v1',
      // Combine the platform-default and Space-shortcut version-2 migrations.
      version: 3,
      storage: createJSONStorage(() => localStorage),
      // See preferences-store.ts — defer to `merge` for normalization.
      migrate: (persisted, version) => {
        const state = persisted && typeof persisted === 'object' ? persisted as Partial<ShortcutsState> : {};
        return { ...state, map: migrateShortcutMap(state.map, version) } as ShortcutsState;
      },
      merge: (persisted, current) => {
        const value = persisted as Partial<ShortcutsState> | undefined;
        return {
          ...current,
          map: normalizeMap(value?.map),
        };
      },
    },
  ),
);

export const shortcutsManager = {
  subscribe(cb: () => void): () => void {
    let prev = useShortcutsStore.getState().map;
    return useShortcutsStore.subscribe((state) => {
      if (state.map === prev) return;
      prev = state.map;
      cb();
    });
  },
  getSnapshot(): ShortcutMap {
    return useShortcutsStore.getState().map;
  },
  get(id: ActionId): KeyBinding {
    return useShortcutsStore.getState().map[id];
  },
  set(id: ActionId, binding: KeyBinding): void {
    useShortcutsStore.getState().set(id, binding);
  },
  reset(id: ActionId): void {
    useShortcutsStore.getState().reset(id);
  },
  resetAll(): void {
    useShortcutsStore.getState().resetAll();
  },
  matches(id: ActionId, e: KeyboardEvent): boolean {
    const b = useShortcutsStore.getState().map[id];
    if (!b) return false;
    if (e.key.toLowerCase() !== b.key.toLowerCase()) return false;
    if (!!b.meta !== e.metaKey) return false;
    if (!!b.ctrl !== e.ctrlKey) return false;
    if (!!b.shift !== e.shiftKey) return false;
    if (!!b.alt !== e.altKey) return false;
    return true;
  },
};

export function useShortcuts(): ShortcutMap {
  return useShortcutsStore((s) => s.map);
}

export function useShortcut(actionId: ActionId, handler: () => void): void {
  const map = useShortcuts();
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (shortcutsManager.matches(actionId, e)) {
        e.preventDefault();
        if (claimShortcutAction(actionId)) handler();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [actionId, handler, map]);
}

const NAMED_KEYS: Record<string, { mac: string; other: string }> = {
  ArrowLeft: { mac: '←', other: '←' },
  ArrowRight: { mac: '→', other: '→' },
  ArrowUp: { mac: '↑', other: '↑' },
  ArrowDown: { mac: '↓', other: '↓' },
  Tab: { mac: '⇥', other: 'Tab' },
  Enter: { mac: '↩', other: 'Enter' },
  Escape: { mac: 'Esc', other: 'Esc' },
  Backspace: { mac: '⌫', other: 'Backspace' },
  Delete: { mac: '⌦', other: 'Delete' },
  ' ': { mac: 'Space', other: 'Space' },
};

// A shifted symbol reads as its keycap, as VS Code shows ⌃⇧- rather than ⌃_.
const SHIFTED_KEYCAPS: Record<string, string> = {
  _: '-', '+': '=', '~': '`', '{': '[', '}': ']', '|': '\\', ':': ';', '"': "'", '<': ',', '>': '.', '?': '/',
};

/**
 * A binding's keys, each as its keycap reads, modifiers first in the order the
 * platform writes them: ⌃⌥⇧⌘ on macOS, Ctrl+Shift+Alt elsewhere (as VS Code).
 */
export function bindingKeys(b: KeyBinding, isMac: boolean = IS_MAC): string[] {
  const keys: string[] = [];
  if (isMac) {
    if (b.ctrl) keys.push('⌃');
    if (b.alt) keys.push('⌥');
    if (b.shift) keys.push('⇧');
    if (b.meta) keys.push('⌘');
  } else {
    if (b.ctrl) keys.push('Ctrl');
    if (b.shift) keys.push('Shift');
    if (b.alt) keys.push('Alt');
    if (b.meta) keys.push('Win');
  }
  const named = NAMED_KEYS[b.key];
  const keycap = b.shift ? SHIFTED_KEYCAPS[b.key] : undefined;
  keys.push(named ? (isMac ? named.mac : named.other) : keycap ?? (b.key.length === 1 ? b.key.toUpperCase() : b.key));
  return keys;
}

/** A binding as text, for tooltips and labels: ⌘B on macOS, Ctrl+B elsewhere. */
export function formatBinding(b: KeyBinding, isMac: boolean = IS_MAC): string {
  return bindingKeys(b, isMac).join(isMac ? '' : '+');
}

/** An action's shortcut as text, following the user's own binding. */
export function useShortcutLabel(actionId: ActionId): string {
  return formatBinding(useShortcutsStore((state) => state.map[actionId]));
}

const ACCELERATOR_KEYS: Record<string, string> = {
  ArrowLeft: 'Left',
  ArrowRight: 'Right',
  ArrowUp: 'Up',
  ArrowDown: 'Down',
  Tab: 'Tab',
  Enter: 'Enter',
  Escape: 'Escape',
  Backspace: 'Backspace',
  Delete: 'Delete',
  ' ': 'Space',
};

/**
 * A binding as an Electron accelerator, for the app menu to show beside its
 * item; null for a key the menu cannot name.
 */
export function toAccelerator(b: KeyBinding, isMac: boolean = IS_MAC): string | null {
  const modifiers: string[] = [];
  if (b.meta) modifiers.push(isMac ? 'Command' : 'Super');
  if (b.ctrl) modifiers.push('Control');
  if (b.alt) modifiers.push('Alt');
  if (b.shift) modifiers.push('Shift');
  const keycap = b.shift ? SHIFTED_KEYCAPS[b.key] : undefined;
  const key = ACCELERATOR_KEYS[b.key]
    ?? keycap
    ?? (/^F([1-9]|1[0-9]|2[0-4])$/.test(b.key) ? b.key : b.key.length === 1 ? b.key.toUpperCase() : null);
  if (!key || (key.length === 1 && !/^[A-Z0-9`\-=[\]\;',./]$/.test(key))) return null;
  return [...modifiers, key].join('+');
}

// When each action last ran, so one keypress runs it once: on macOS the app
// menu also holds each shortcut it shows, and may see the same press.
const lastRunAt = new Map<string, number>();
const SAME_PRESS_MS = 120;

/** Whether an action may run now: false when it already ran for this press. */
export function claimShortcutAction(id: string, now: number = performance.now()): boolean {
  const last = lastRunAt.get(id);
  if (last !== undefined && now - last >= 0 && now - last < SAME_PRESS_MS) return false;
  lastRunAt.set(id, now);
  return true;
}

export function bindingToElectronAccelerator(b: KeyBinding): string | null {
  if (!b.meta && !b.ctrl && !b.shift && !b.alt) return null;
  const isMac = typeof navigator !== 'undefined' && navigator.platform.toLowerCase().includes('mac');
  const parts: string[] = [];
  if (b.ctrl) parts.push('Control');
  if (b.alt) parts.push('Alt');
  if (b.shift) parts.push('Shift');
  if (b.meta) parts.push(isMac ? 'Command' : 'Super');

  const aliases: Record<string, string> = {
    ' ': 'Space',
    ArrowUp: 'Up',
    ArrowDown: 'Down',
    ArrowLeft: 'Left',
    ArrowRight: 'Right',
    Escape: 'Esc',
  };
  const key = aliases[b.key] ?? (b.key.length === 1 ? b.key.toUpperCase() : b.key);
  return [...parts, key].join('+');
}

export function formatElectronAccelerator(accelerator: string): string {
  const isMac = typeof navigator !== 'undefined' && navigator.platform.toLowerCase().includes('mac');
  if (!isMac) {
    return accelerator
      .replaceAll('CommandOrControl', 'Ctrl')
      .replaceAll('Control', 'Ctrl')
      .replaceAll('Super', 'Win');
  }
  return accelerator
    .split('+')
    .map((part) => ({
      CommandOrControl: '⌘',
      Command: '⌘',
      Control: '⌃',
      Alt: '⌥',
      Shift: '⇧',
      Super: '⌘',
      Space: 'Space',
    }[part] ?? part))
    .join('');
}

/** Capture the next keyboard event into a KeyBinding. */
export function captureBinding(e: KeyboardEvent): KeyBinding | null {
  // Ignore bare modifier keypresses.
  if (['Meta', 'Control', 'Shift', 'Alt'].includes(e.key)) return null;
  return {
    key: e.key,
    meta: e.metaKey,
    ctrl: e.ctrlKey,
    shift: e.shiftKey,
    alt: e.altKey,
  };
}

export function useSetShortcut(): (id: ActionId, binding: KeyBinding) => void {
  return useCallback((id, binding) => shortcutsManager.set(id, binding), []);
}
