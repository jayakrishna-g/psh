/**
 * A key press main hands to the renderer. Keys typed while a native browser
 * view has focus never reach the app's document, so main relays the few that
 * belong to the app and the renderer replays them on `window`, where the
 * usual listeners pick them up.
 */
export type ForwardedKey = {
  type: 'keydown' | 'keyup';
  key: string;
  code: string;
  ctrlKey: boolean;
  metaKey: boolean;
  shiftKey: boolean;
  altKey: boolean;
};

/** The fields of Electron's `Input` a forwarded key needs. */
export type ForwardableInput = {
  type: string;
  key: string;
  code?: string;
  control: boolean;
  meta: boolean;
  shift: boolean;
  alt: boolean;
};

export function forwardedKeyFromInput(input: ForwardableInput): ForwardedKey {
  return {
    type: input.type === 'keyUp' ? 'keyup' : 'keydown',
    key: input.key,
    code: input.code ?? '',
    ctrlKey: input.control,
    metaKey: input.meta,
    shiftKey: input.shift,
    altKey: input.alt,
  };
}
