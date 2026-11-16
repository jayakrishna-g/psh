/**
 * Ctrl+Tab between recent chats, the way editors switch files: a tap flips
 * to the chat before this one; holding Ctrl and pressing Tab again walks
 * further back (Shift walks forward) through the command palette's chat
 * list, and letting go of Ctrl opens the highlighted chat — or a number key
 * opens its chat at once. Escape cancels. The palette shows only once the
 * hold outlasts a tap, so quick flips never flash it.
 *
 * Kept free of React and the DOM: CommandPalette.tsx feeds it window key
 * events and renders its snapshot.
 */

import type { ChatEntry } from '@/features/chat/lib/chat-entries';
import type { KeyBinding } from '@/features/settings/lib/shortcuts-store';

export type SwitchStep = 1 | -1;

type KeyLike = Pick<KeyboardEvent, 'key' | 'ctrlKey' | 'metaKey' | 'altKey' | 'shiftKey'> & { code?: string };
type ModifierLike = Pick<KeyboardEvent, 'ctrlKey' | 'metaKey' | 'altKey'>;

/**
 * The step a press asks for: the binding walks back through recent chats,
 * with Shift forward again. A binding that already includes Shift has no
 * reverse.
 */
export function switchStep(event: KeyLike, binding: KeyBinding): SwitchStep | null {
  if (event.key.toLowerCase() !== binding.key.toLowerCase()) return null;
  if (event.ctrlKey !== Boolean(binding.ctrl)) return null;
  if (event.metaKey !== Boolean(binding.meta)) return null;
  if (event.altKey !== Boolean(binding.alt)) return null;
  if (binding.shift) return event.shiftKey ? 1 : null;
  return event.shiftKey ? -1 : 1;
}

/** Whether the binding's modifiers are still down; letting go opens the pick. */
export function holdsSwitchModifiers(event: ModifierLike, binding: KeyBinding): boolean {
  return (!binding.ctrl || event.ctrlKey)
    && (!binding.meta || event.metaKey)
    && (!binding.alt || event.altKey);
}

/** A binding without a modifier has nothing to hold: each press switches at once. */
export function isHoldableBinding(binding: KeyBinding): boolean {
  return Boolean(binding.ctrl || binding.meta || binding.alt);
}

/**
 * Where the highlight starts. Walking back, it is the chat before the
 * current one (the most recent when no chat is open); walking forward, the
 * oldest. Null when there is nothing to switch to.
 */
export function firstSwitchIndex(count: number, currentIsFirst: boolean, step: SwitchStep): number | null {
  const others = currentIsFirst ? count - 1 : count;
  if (others <= 0) return null;
  if (step === -1) return count - 1;
  return currentIsFirst ? 1 : 0;
}

export function stepSwitchIndex(index: number, count: number, step: SwitchStep): number {
  return (index + step + count) % count;
}

/**
 * The number a digit key stands for, 1–9 on the top row or the keypad. Read
 * from the physical key: with Shift or Option held, `key` is a symbol.
 */
export function digitOf(event: { code?: string }): number | null {
  const match = /^(?:Digit|Numpad)([1-9])$/.exec(event.code ?? '');
  return match ? Number(match[1]) : null;
}

/**
 * Each chat's number key: 1–9 down the list, skipping the chat on screen,
 * which there is no point opening. Null past nine.
 */
export function chatNumbers(rows: readonly { current: boolean }[]): Array<number | null> {
  let next = 1;
  return rows.map((row) => (row.current || next > 9 ? null : next++));
}

// ── Controller ───────────────────────────────────────────────────────────────

export type SwitcherSession = {
  rows: readonly ChatEntry[];
  index: number;
  /** Past the tap threshold, so the list is on screen. */
  visible: boolean;
};

type SwitcherKeyEvent = KeyLike & Pick<KeyboardEvent, 'isComposing' | 'preventDefault' | 'stopImmediatePropagation'> & {
  target?: EventTarget | null;
};

export type ChatSwitcherDeps = {
  binding: () => KeyBinding;
  /** The recent chats, most recent first, built when a switch starts. */
  rows: () => ChatEntry[];
  open: (row: ChatEntry) => void;
  /** Whether a switch may start now (not over a dialog, not while recording a shortcut). */
  canStart: (event: SwitcherKeyEvent) => boolean;
  /** A switch began (the palette isn't showing yet). */
  onStart?: () => void;
  revealDelayMs?: number;
  setTimer?: (callback: () => void, ms: number) => unknown;
  clearTimer?: (timer: unknown) => void;
};

/** How long a hold must last before the list shows; a tap is shorter. */
export const SWITCHER_REVEAL_DELAY_MS = 150;

export class ChatSwitcherController {
  private session: SwitcherSession | null = null;
  private revealTimer: unknown = null;
  private readonly listeners = new Set<() => void>();

  constructor(private readonly deps: ChatSwitcherDeps) {}

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  getSnapshot = (): SwitcherSession | null => this.session;

  handleKeyDown = (event: SwitcherKeyEvent): void => {
    if (event.isComposing) return;
    const binding = this.deps.binding();
    const step = switchStep(event, binding);
    if (step !== null) {
      if (!this.session && !this.deps.canStart(event)) return;
      consume(event);
      if (this.session) this.move(step);
      else this.start(step, binding);
      return;
    }
    if (!this.session) return;
    // The release happened where this window couldn't hear it.
    if (!holdsSwitchModifiers(event, binding)) {
      this.commit();
      return;
    }
    const number = digitOf(event);
    if (number !== null) {
      consume(event);
      const index = chatNumbers(this.session.rows).indexOf(number);
      if (index >= 0) this.pick(index);
      return;
    }
    if (event.key === 'Escape') {
      consume(event);
      this.cancel();
    } else if (event.key === 'Enter') {
      consume(event);
      this.commit();
    } else if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      consume(event);
      this.move(event.key === 'ArrowDown' ? 1 : -1);
    }
  };

  handleKeyUp = (event: ModifierLike): void => {
    if (this.session && !holdsSwitchModifiers(event, this.deps.binding())) this.commit();
  };

  /** The window lost focus mid-switch: the reader went elsewhere. */
  handleBlur = (): void => {
    this.cancel();
  };

  highlight(index: number): void {
    if (!this.session || index === this.session.index) return;
    if (index < 0 || index >= this.session.rows.length) return;
    this.update({ ...this.session, index });
  }

  pick(index: number): void {
    this.highlight(index);
    this.commit();
  }

  cancel(): void {
    this.end();
  }

  commit(): void {
    const session = this.session;
    this.end();
    const row = session?.rows[session.index];
    if (row && !row.current) this.deps.open(row);
  }

  private start(step: SwitchStep, binding: KeyBinding): void {
    const rows = this.deps.rows();
    const index = firstSwitchIndex(rows.length, rows[0]?.current ?? false, step);
    if (index === null) return;
    if (!isHoldableBinding(binding)) {
      this.deps.open(rows[index]!);
      return;
    }
    this.deps.onStart?.();
    this.update({ rows, index, visible: false });
    const setTimer = this.deps.setTimer ?? ((callback, ms) => setTimeout(callback, ms));
    this.revealTimer = setTimer(() => {
      this.revealTimer = null;
      if (this.session) this.update({ ...this.session, visible: true });
    }, this.deps.revealDelayMs ?? SWITCHER_REVEAL_DELAY_MS);
  }

  private move(step: SwitchStep): void {
    if (!this.session) return;
    this.update({ ...this.session, index: stepSwitchIndex(this.session.index, this.session.rows.length, step) });
  }

  private end(): void {
    if (this.revealTimer !== null) {
      const clearTimer = this.deps.clearTimer ?? ((timer) => clearTimeout(timer as ReturnType<typeof setTimeout>));
      clearTimer(this.revealTimer);
      this.revealTimer = null;
    }
    if (this.session) this.update(null);
  }

  private update(session: SwitcherSession | null): void {
    this.session = session;
    for (const listener of this.listeners) listener();
  }
}

function consume(event: Pick<KeyboardEvent, 'preventDefault' | 'stopImmediatePropagation'>): void {
  event.preventDefault();
  event.stopImmediatePropagation();
}
