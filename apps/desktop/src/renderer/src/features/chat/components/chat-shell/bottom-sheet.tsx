import React, { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { cn } from '@/lib/utils';
import { GLASS_PANEL_CLASS } from '@/ui/menu-surface';
import { useConversationVisible } from '@/chat-dock/conversation-visibility';
import { composerAttachmentProps } from '../composer-attachment';

/** The drawer slot's surface: attached to the composer's top edge, hanging free above it. */
const drawerAttachment = composerAttachmentProps({ edge: 'top', tucked: false, elevated: true });

type ChatBottomSheetProps = {
  /** Render the sheet (when false, nothing mounts). */
  open: boolean;
  /** Required accessible label. */
  ariaLabel: string;
  /**
   * Approval-style modal flag. Use `true` for surfaces that block the
   * agent waiting for input (the chat is paused), `false` for advisory
   * surfaces the user can dismiss with Esc.
   */
  modal?: boolean;
  /**
   * Fired when the user presses Escape. Callers handle their own dismiss
   * semantics — approval sheets ignore Esc (modal), plan sheet dismisses
   * the local pill. After ``onEscape`` runs we focus the composer textarea
   * regardless so the keyboard stays in the conversation.
   */
  onEscape?: () => void;
  children: ReactNode;
  /** Optional class on the inner card. */
  className?: string;
  /** Keep the transcript visible and interactive outside the inner card. */
  transparentOutside?: boolean;
  /**
   * Out of the way but still mounted: the content shows itself elsewhere
   * (a collapsed question docks above the composer) and keeps its state
   * for when the sheet opens again.
   */
  docked?: boolean;
  /**
   * Dock the card on the composer's top edge (T3 Code's attached banner)
   * instead of covering the composer. Needs the composer's drawer slot; with
   * none (the expanded composer) the sheet covers the composer as before.
   */
  dockAbove?: boolean;
};

/** Selector for the composer textarea. Used to refocus on Esc. */
const COMPOSER_TEXTAREA_SELECTOR = '.cairnly-chat-composer-input';

function focusComposer(owner: ParentNode = document) {
  const el = owner.querySelector<HTMLElement>(COMPOSER_TEXTAREA_SELECTOR);
  el?.focus();
}

/**
 * Bottom-sheet shell used by blocking ``ApprovalSheet`` interactions and
 * any future composer-replacing surface.
 *
 * Positioning contract: the sheet is ``absolute`` anchored to the bottom
 * of its containing block — that block must be ``position: relative``.
 * The chat-shell sets ``relative`` on the composer wrapper so the sheet
 * sits exactly over the textarea + git bar.
 *
 * Defaults:
 * - **Width:** the composer's rail (``max-w-chat`` with its ``px-2``), so the
 *   card's edges line up with the composer it covers.
 * - **Min height:** the full composer wrapper (``min-h-full``) so short
 *   sheets don't look like a skinny banner.
 * - **Growth:** anchored to ``bottom-0``; tall content extends upward
 *   over the message scroll area.
 * - **Esc:** invokes ``onEscape`` then refocuses the composer textarea.
 * - **Opaque background by default** so the composer behind is fully
 *   obscured. Focused floating sheets can opt into a transparent outside
 *   area while keeping their inner card opaque and interactive.
 */
export function ChatBottomSheet({
  open,
  ariaLabel,
  modal = false,
  onEscape,
  children,
  className,
  transparentOutside = false,
  docked = false,
  dockAbove = false,
}: ChatBottomSheetProps) {
  const visible = useConversationVisible();
  const sheetRef = useRef<HTMLDivElement>(null);
  const anchorRef = useRef<HTMLSpanElement>(null);
  const [drawerSlot, setDrawerSlot] = useState<HTMLElement | null>(null);
  // The composer's drawer slot, found from where this sheet mounts: its own
  // wrapper holds the composer. Looked up after every render, since the slot
  // comes and goes as the composer expands and collapses.
  useLayoutEffect(() => {
    const slot = dockAbove
      ? anchorRef.current?.parentElement?.querySelector<HTMLElement>('[data-composer-drawer-slot]') ?? null
      : null;
    setDrawerSlot((current) => (current === slot ? current : slot));
  });
  useEffect(() => {
    if (!open || docked || !visible) return;
    const handler = (e: KeyboardEvent) => {
      if (e.key !== 'Escape' || e.defaultPrevented) return;
      // A retained Space or another split pane must not consume this key.
      // The containing composer rail owns both the sheet and its editor.
      const owner = (sheetRef.current ?? anchorRef.current)?.parentElement;
      const target = e.target instanceof Node ? e.target : document.activeElement;
      if (!owner || !target || !owner.contains(target)) return;
      // Modal sheets (e.g. approval) shouldn't dismiss on Esc — but they
      // can still want focus to return to the composer for keyboard flow.
      e.preventDefault();
      onEscape?.();
      focusComposer(owner);
    };
    window.addEventListener('keydown', handler);
    return () => window.removeEventListener('keydown', handler);
  }, [open, docked, onEscape, visible]);

  if (!open) return null;

  // Docked above the composer, the card leaves the composer visible and
  // usable below it, so nothing overlaps.
  if (dockAbove && drawerSlot) {
    return (
      <>
        <span ref={anchorRef} hidden />
        {createPortal(
          <div
            ref={sheetRef}
            {...drawerAttachment}
            className={cn(
              drawerAttachment.className,
              'pointer-events-auto w-full',
              'animate-in fade-in slide-in-from-bottom-2 duration-150',
              docked && 'hidden',
              className,
            )}
            role="dialog"
            aria-modal={modal}
            aria-label={ariaLabel}
            data-composer-drawer-sheet
          >
            {children}
          </div>,
          drawerSlot,
        )}
      </>
    );
  }

  return (
    <>
    {dockAbove && <span ref={anchorRef} hidden />}
    <div
      ref={sheetRef}
      className={cn(
        // The composer wrapper has ``pl-6 pr-8``: the conversation's 24px
        // gutter, plus on the right the transcript's 8px scrollbar gutter.
        // `absolute inset-x-0` anchors the sheet to the wrapper's PADDING box
        // (CSS rule for abs-positioned descendants). Re-apply the same here so
        // the sheet keeps the conversation's edges in both opaque and
        // transparent modes, and ``pb-2`` the wrapper's, so the card ends
        // where the composer does.
        'absolute inset-x-0 bottom-0 z-30 flex min-h-full flex-col pl-6 pr-8 pb-2',
        'animate-in fade-in slide-in-from-bottom-2 duration-150',
        transparentOutside
          ? 'pointer-events-none'
          : 'pointer-events-auto bg-background',
        docked && 'hidden',
      )}
      role="dialog"
      aria-modal={modal}
      aria-label={ariaLabel}
    >
      {/* The composer's own rail (ChatInputComposer: mx-auto max-w-chat px-2);
          ``mt-auto`` pushes the card to the bottom of the sheet area. */}
      <div className="mx-auto mt-auto flex w-full max-w-chat flex-col px-2">
        <div
          className={cn(
            'pointer-events-auto w-full rounded-lg shadow-lg',
            GLASS_PANEL_CLASS,
            className,
          )}
        >
          {children}
        </div>
      </div>
    </div>
    </>
  );
}

export { focusComposer };
