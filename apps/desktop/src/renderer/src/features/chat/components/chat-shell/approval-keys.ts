/**
 * Keyboard choices for a tool approval: Cmd+Enter allows once,
 * Cmd+Shift+Enter allows for the project, Cmd+Backspace denies (Ctrl on
 * Windows and Linux). Every choice needs the platform's command modifier, so
 * neither a key typed into the composer nor a stray Enter ever decides an
 * approval. Pure, so the approval sheet's keyboard rules are testable on
 * their own.
 */

import { PRIMARY_MODIFIER, primaryModifier, type KeyBinding } from '@/features/settings/lib/shortcuts-store';

export type ApprovalKeyAction = 'allow-once' | 'allow-project' | 'deny';

const ACTIONS: readonly ApprovalKeyAction[] = ['allow-once', 'allow-project', 'deny'];

const IS_MAC = PRIMARY_MODIFIER.meta === true;

type ApprovalKeyEvent = Pick<
  KeyboardEvent,
  'key' | 'metaKey' | 'ctrlKey' | 'shiftKey' | 'altKey' | 'isComposing' | 'repeat'
>;

/** The keys an approval choice answers to, for matching and for its keycaps. */
export function approvalBinding(action: ApprovalKeyAction, isMac: boolean = IS_MAC): KeyBinding {
  const primary = primaryModifier(isMac);
  switch (action) {
    case 'allow-once':
      return { key: 'Enter', ...primary };
    case 'allow-project':
      return { key: 'Enter', shift: true, ...primary };
    case 'deny':
      return { key: 'Backspace', ...primary };
  }
}

/** The choice a key press makes, or null. Holding the keys never repeats it. */
export function approvalActionForKey(
  event: ApprovalKeyEvent,
  isMac: boolean = IS_MAC,
): ApprovalKeyAction | null {
  if (event.repeat || event.isComposing) return null;
  return ACTIONS.find((action) => {
    const binding = approvalBinding(action, isMac);
    return event.key === binding.key
      && event.metaKey === Boolean(binding.meta)
      && event.ctrlKey === Boolean(binding.ctrl)
      && event.shiftKey === Boolean(binding.shift)
      && event.altKey === Boolean(binding.alt);
  }) ?? null;
}

/** The same keys in `aria-keyshortcuts` form: "Meta+Shift+Enter". */
export function approvalAriaKeys(action: ApprovalKeyAction, isMac: boolean = IS_MAC): string {
  const binding = approvalBinding(action, isMac);
  return [
    binding.ctrl && 'Control',
    binding.alt && 'Alt',
    binding.shift && 'Shift',
    binding.meta && 'Meta',
    binding.key,
  ].filter(Boolean).join('+');
}
