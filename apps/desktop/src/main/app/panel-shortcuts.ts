type KeyboardInput = {
  type: string;
  key: string;
  code?: string;
  alt: boolean;
  shift: boolean;
  meta: boolean;
  control: boolean;
};

type RelayDecision = { forward: boolean; block: boolean };

const PASS: RelayDecision = { forward: false, block: false };
const FORWARD: RelayDecision = { forward: true, block: false };
const FORWARD_AND_BLOCK: RelayDecision = { forward: true, block: true };

/**
 * Cmd/Ctrl+W belongs to the active workbench panel, not the desktop window.
 * Keep Shift+Cmd/Ctrl+W available for the explicit Close Window menu action.
 */
export function isCloseActivePanelShortcut(input: KeyboardInput): boolean {
  return input.type === 'keyDown'
    && !input.alt
    && !input.shift
    && (input.meta || input.control)
    && input.key.toLowerCase() === 'w';
}

/**
 * Ctrl+Tab (Shift walks back) switches between recent chats on every
 * platform; Cmd+Tab is the macOS app switcher.
 */
export function isChatSwitcherShortcut(input: KeyboardInput): boolean {
  return input.type === 'keyDown'
    && input.control
    && !input.meta
    && !input.alt
    && input.key === 'Tab';
}

/**
 * Which keys a focused page must hand over during a chat switch: the
 * Ctrl+Tab presses that open and step it, then, while Ctrl is still held,
 * a digit that jumps to a chat, Escape, and the Control release that ends
 * it. Any other key pressed without Ctrl ends the relay, so a switch
 * finished elsewhere never keeps a stale one. One relay per page.
 */
export function createChatSwitcherRelay(): (input: KeyboardInput) => RelayDecision {
  let holding = false;
  return (input) => {
    if (isChatSwitcherShortcut(input)) {
      holding = true;
      return FORWARD_AND_BLOCK;
    }
    if (!holding) return PASS;
    if (input.type === 'keyUp' && input.key === 'Control') {
      holding = false;
      // The page saw Ctrl go down; let it see Ctrl come up too.
      return FORWARD;
    }
    if (input.type !== 'keyDown') return PASS;
    if (!input.control) {
      holding = false;
      return PASS;
    }
    return input.key === 'Escape' || /^(?:Digit|Numpad)[1-9]$/.test(input.code ?? '')
      ? FORWARD_AND_BLOCK
      : PASS;
  };
}

/** Cmd/Ctrl+T opens the workbench's existing add-panel chooser as a new tab. */
export function isOpenNewPanelShortcut(input: KeyboardInput): boolean {
  return input.type === 'keyDown'
    && !input.alt
    && !input.shift
    && (input.meta || input.control)
    && input.key.toLowerCase() === 't';
}
