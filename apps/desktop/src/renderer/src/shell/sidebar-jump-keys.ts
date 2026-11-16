import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { digitOf } from '@/features/command-palette/lib/chat-switch';
import { PRIMARY_MODIFIER, type KeyBinding } from '@/features/settings/lib/shortcuts-store';

type Primary = Pick<KeyBinding, 'meta' | 'ctrl'>;

type JumpKeyEvent = {
  key: string;
  code?: string;
  metaKey: boolean;
  ctrlKey: boolean;
  shiftKey: boolean;
  altKey: boolean;
};

/** How long ⌘ (Ctrl elsewhere) must be held before the jump keys show, so a shortcut press never flashes them. */
export const JUMP_HINT_DELAY_MS = 350;

/** Whether the key is the platform's primary modifier itself: ⌘ on macOS, Ctrl elsewhere. */
export function isPrimaryModifierKey(key: string, primary: Primary = PRIMARY_MODIFIER): boolean {
  return primary.meta ? key === 'Meta' : key === 'Control';
}

/** The row (0-based) a ⌘1–9 press opens, or null when the press is anything else. */
export function jumpIndexFor(event: JumpKeyEvent, primary: Primary = PRIMARY_MODIFIER): number | null {
  const held = primary.meta ? event.metaKey && !event.ctrlKey : event.ctrlKey && !event.metaKey;
  if (!held || event.shiftKey || event.altKey) return null;
  const digit = digitOf(event);
  return digit === null ? null : digit - 1;
}

/** The label a row's jump key shows: ⌘1 on macOS, Ctrl+1 elsewhere. */
export function jumpHintLabel(index: number, primary: Primary = PRIMARY_MODIFIER): string {
  return `${primary.meta ? '⌘' : 'Ctrl+'}${index + 1}`;
}

/** Another surface owns the keys while the palette or a dialog is open. */
function keysBelongElsewhere(): boolean {
  return Boolean(document.querySelector('[cmdk-root], [role="dialog"][data-open], [role="dialog"][data-state="open"], [role="alertdialog"]'));
}

/**
 * The sidebar's jump keys: holding ⌘ (Ctrl elsewhere) shows ⌘1–⌘9 on the
 * first nine chats, and pressing one opens that chat. Returns whether the
 * hints are showing.
 */
export function useSidebarJumpKeys(count: number, onJump: (index: number) => void, enabled = true): boolean {
  const [showing, setShowing] = useState(false);
  const jump = useRef(onJump);
  useLayoutEffect(() => {
    jump.current = onJump;
  });

  useEffect(() => {
    if (!enabled) return;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const hide = () => {
      if (timer) clearTimeout(timer);
      timer = null;
      setShowing(false);
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (isPrimaryModifierKey(event.key)) {
        if (!timer && !keysBelongElsewhere()) timer = setTimeout(() => setShowing(true), JUMP_HINT_DELAY_MS);
        return;
      }
      const index = jumpIndexFor(event);
      // A press something else already handled (an editor, a bound shortcut) is not a jump.
      if (index !== null && index < count && !event.defaultPrevented && !keysBelongElsewhere()) {
        event.preventDefault();
        hide();
        jump.current(index);
        return;
      }
      // Any other key with ⌘ is a shortcut, not a jump: no hints for it.
      hide();
    };
    const onKeyUp = (event: KeyboardEvent) => {
      if (isPrimaryModifierKey(event.key)) hide();
    };
    window.addEventListener('keydown', onKeyDown);
    window.addEventListener('keyup', onKeyUp);
    window.addEventListener('blur', hide);
    return () => {
      hide();
      window.removeEventListener('keydown', onKeyDown);
      window.removeEventListener('keyup', onKeyUp);
      window.removeEventListener('blur', hide);
    };
  }, [count, enabled]);

  return enabled && showing;
}
