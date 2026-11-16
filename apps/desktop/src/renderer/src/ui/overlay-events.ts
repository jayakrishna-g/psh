import { createContext, useContext, useLayoutEffect, useState } from 'react';

/**
 * The focus and dismissal hooks the overlay wrappers accept on their content:
 * `onOpenAutoFocus`, `onEscapeKeyDown` and the rest, as shadcn's Radix
 * components took them. Base UI expresses the same things as `initialFocus` /
 * `finalFocus` on the popup and a cancellable `onOpenChange` on the root, so
 * this module translates once, here, and call sites keep saying "don't steal
 * focus" or "don't close while busy" next to the content they describe.
 */
export type OverlayEvent = {
  preventDefault(): void;
  readonly defaultPrevented: boolean;
  /** What the pointer, key or focus landed on. */
  readonly target: EventTarget | null;
  readonly detail: { originalEvent?: Event };
};

export type OverlayFocusProps = {
  /** Call `preventDefault()` to keep focus where it is when the overlay opens. */
  onOpenAutoFocus?: (event: OverlayEvent) => void;
  /** Call `preventDefault()` to skip returning focus to the trigger on close. */
  onCloseAutoFocus?: (event: OverlayEvent) => void;
};

export type OverlayDismissProps = {
  /** Call `preventDefault()` to stay open. */
  onEscapeKeyDown?: (event: OverlayEvent) => void;
  onPointerDownOutside?: (event: OverlayEvent) => void;
  onFocusOutside?: (event: OverlayEvent) => void;
  /** Both pointer and focus outside. */
  onInteractOutside?: (event: OverlayEvent) => void;
};

function overlayEvent(native?: Event): OverlayEvent {
  let prevented = false;
  return {
    preventDefault() {
      prevented = true;
    },
    get defaultPrevented() {
      return prevented;
    },
    target: native?.target ?? null,
    detail: { originalEvent: native },
  };
}

function focusHandler(handler: (event: OverlayEvent) => void) {
  return () => {
    const event = overlayEvent();
    handler(event);
    return !event.defaultPrevented;
  };
}

/** `initialFocus` / `finalFocus` for a popup: the default, unless the handler prevented it. */
export function overlayFocus({ onOpenAutoFocus, onCloseAutoFocus }: OverlayFocusProps) {
  return {
    ...(onOpenAutoFocus ? { initialFocus: focusHandler(onOpenAutoFocus) } : {}),
    ...overlayFinalFocus({ onCloseAutoFocus }),
  };
}

/**
 * `finalFocus` alone, for menus and selects: Base UI moves focus into them
 * itself on open and takes no `initialFocus`.
 */
export function overlayFinalFocus({ onCloseAutoFocus }: Pick<OverlayFocusProps, 'onCloseAutoFocus'>) {
  return onCloseAutoFocus ? { finalFocus: focusHandler(onCloseAutoFocus) } : {};
}

type ChangeDetails = { reason: string; event: Event; cancel: () => void };

/**
 * Where the content leaves its dismissal handlers for the root. Context values
 * are frozen to the React Compiler, so the content calls `set` rather than
 * writing to a shared ref.
 */
function createDismissSlot() {
  let handlers: OverlayDismissProps = {};
  return {
    set(next: OverlayDismissProps) {
      handlers = next;
    },
    get: () => handlers,
  };
}

type DismissSlot = ReturnType<typeof createDismissSlot>;

const DismissContext = createContext<DismissSlot | null>(null);
export const OverlayDismissProvider = DismissContext.Provider;

/** The root's half: a slot the content fills, and the `onOpenChange` that consults it. */
export function useOverlayDismiss<Details extends ChangeDetails>(
  onOpenChange: ((open: boolean, details: Details) => void) | undefined,
) {
  const [handlers] = useState(createDismissSlot);
  const handleOpenChange = (open: boolean, details: Details) => {
    if (!open && dismissPrevented(handlers.get(), details)) {
      details.cancel();
      return;
    }
    onOpenChange?.(open, details);
  };
  return { handlers, onOpenChange: handleOpenChange };
}

function dismissPrevented(handlers: OverlayDismissProps, details: ChangeDetails) {
  const listeners =
    details.reason === 'escape-key'
      ? [handlers.onEscapeKeyDown]
      : details.reason === 'outside-press'
        ? [handlers.onPointerDownOutside, handlers.onInteractOutside]
        : details.reason === 'focus-out'
          ? [handlers.onFocusOutside, handlers.onInteractOutside]
          : [];
  const event = overlayEvent(details.event);
  for (const listener of listeners) listener?.(event);
  return event.defaultPrevented;
}

/** The content's half: hands its dismissal handlers to the enclosing root. */
export function useRegisterOverlayDismiss(props: OverlayDismissProps) {
  const slot = useContext(DismissContext);
  const { onEscapeKeyDown, onPointerDownOutside, onFocusOutside, onInteractOutside } = props;
  useLayoutEffect(() => {
    if (!slot) return;
    slot.set({ onEscapeKeyDown, onPointerDownOutside, onFocusOutside, onInteractOutside });
    return () => slot.set({});
  }, [slot, onEscapeKeyDown, onPointerDownOutside, onFocusOutside, onInteractOutside]);
}
