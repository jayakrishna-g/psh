import React, { forwardRef, type HTMLAttributes } from 'react';
// Rendered under ModelFallbackCard, whose tests CI runs from the repo root:
// a relative import and React in scope (see composer-banner.tsx).
import { cn } from '../../../lib/utils';

/**
 * A surface attached to the composer card's edge, as T3 Code's composer
 * stack: the card's own glass and outline, open on the side that meets the
 * card. Everything that docks to the composer uses it, so they read as one
 * object:
 *
 * - top, tucked:     the agents strip and the banner stack (composer-banner.tsx)
 * - top, floating:   the slash and @ menu and the bottom sheet, in the drawer slot
 * - bottom, tucked:  the git and mode strip under the card (run-context-strip.tsx)
 *
 * Tucked attachments sit 22px in from each side, clearing the card's corners,
 * and run 24px under the card so the seam is the card's own edge. Floating
 * ones hang from a slot above the card. The look lives in globals.css
 * (.cairnly-composer-attachment), keyed by the data attributes set here.
 */

export type ComposerAttachmentEdge = 'top' | 'bottom';
/** error and warning tint the outline and fill; default is the card's own edge. */
export type ComposerAttachmentTone = 'default' | 'error' | 'warning';

export type ComposerAttachmentOptions = {
  edge: ComposerAttachmentEdge;
  tone?: ComposerAttachmentTone;
  /** Inset and run under the card (default), or hang free from the drawer slot. */
  tucked?: boolean;
  /** Cast a shadow away from the card. */
  elevated?: boolean;
};

const TUCKED: Record<ComposerAttachmentEdge, string> = {
  top: 'mx-[1.375rem] -mb-6 pb-[1.25rem]',
  bottom: 'mx-[1.375rem] -mt-6 pt-[1.25rem]',
};

/** Class and data attributes for an element that is itself the attachment. */
export function composerAttachmentProps({
  edge,
  tone = 'default',
  tucked = true,
  elevated = false,
}: ComposerAttachmentOptions) {
  return {
    className: cn('cairnly-composer-attachment', tucked && TUCKED[edge]),
    'data-composer-attachment': edge,
    'data-tone': tone,
    'data-tucked': tucked ? '' : undefined,
    'data-elevated': elevated ? '' : undefined,
  };
}

export const ComposerAttachment = forwardRef<
  HTMLDivElement,
  ComposerAttachmentOptions & HTMLAttributes<HTMLDivElement>
>(function ComposerAttachment({ edge, tone, tucked, elevated, className, ...props }, ref) {
  const attachment = composerAttachmentProps({ edge, tone, tucked, elevated });
  return <div ref={ref} {...props} {...attachment} className={cn(attachment.className, className)} />;
});
