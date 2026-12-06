import React, { useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { ChevronDownIcon, XIcon } from 'lucide-react';
import { useTranslation } from 'react-i18next';
// ModelFallbackCard renders this, and CI runs its tests from the repo root,
// where tsx sees neither the renderer's @/ alias nor its automatic JSX
// runtime: so a relative import, and React in scope.
import { cn } from '../../../lib/utils';
import { ComposerAttachment } from './composer-attachment';

/**
 * T3 Code's composer banner stack: the notices about this chat (a failed
 * reply, retries used up, the machine offline, a model switch) attached to
 * the composer's top edge as one stack, instead of loose cards above it.
 *
 * Each notice keeps deciding for itself whether it shows and renders one
 * <ComposerBanner>; the stack orders whatever banners are on screen, most
 * urgent first, and folds all but that one behind a "more" row.
 */

export type ComposerBannerVariant = 'error' | 'warning' | 'default';
/** urgent: needs the reader now; activity: something in progress; notice: for information. */
export type ComposerBannerPriority = 'urgent' | 'activity' | 'notice';

/** Errors and warnings first, then activity, then notices (T3's order). */
export function composerBannerRank(variant: ComposerBannerVariant, priority?: ComposerBannerPriority): number {
  if (priority === 'urgent' || variant === 'error' || variant === 'warning') return 0;
  if (priority === 'activity') return 1;
  return 2;
}

export function ComposerBanner({
  variant = 'default',
  priority,
  icon,
  title,
  children,
  actions,
  onDismiss,
  dismissLabel,
  footer,
  className,
  ...data
}: {
  variant?: ComposerBannerVariant;
  priority?: ComposerBannerPriority;
  icon?: ReactNode;
  title?: ReactNode;
  children?: ReactNode;
  actions?: ReactNode;
  onDismiss?: () => void;
  dismissLabel?: string;
  /** Below the row, full width (a countdown bar). */
  footer?: ReactNode;
  className?: string;
} & { [key: `data-${string}`]: string | undefined }) {
  return (
    <div
      {...data}
      data-composer-banner=""
      data-variant={variant}
      data-rank={composerBannerRank(variant, priority)}
      role={variant === 'error' ? 'alert' : 'status'}
      aria-live={variant === 'error' ? 'assertive' : 'polite'}
      className={cn('cairnly-composer-banner flex min-w-0 flex-col', className)}
    >
      <div className="flex min-w-0 items-start gap-2 px-3 py-2 text-xs leading-5">
        {icon && <span className="cairnly-composer-banner-icon flex h-5 w-4 shrink-0 items-center justify-center [&>svg]:size-3.5">{icon}</span>}
        <div className="min-w-0 flex-1 break-words">
          {title && <div className="font-medium text-foreground">{title}</div>}
          {children && <div className={cn(title ? 'text-muted-foreground' : 'text-foreground')}>{children}</div>}
        </div>
        {actions && <div className="flex shrink-0 flex-wrap items-center justify-end gap-1">{actions}</div>}
        {onDismiss && (
          <button
            type="button"
            onClick={onDismiss}
            aria-label={dismissLabel}
            className="-mr-1 flex size-5 shrink-0 items-center justify-center rounded-md text-muted-foreground hover:bg-hover hover:text-foreground"
          >
            <XIcon className="size-3.5" aria-hidden />
          </button>
        )}
      </div>
      {footer}
    </div>
  );
}

/** The stack's direct child that holds a banner (a notice may wrap its banner). */
function stackChildOf(stack: HTMLElement, banner: Element): HTMLElement | null {
  let node: Element | null = banner;
  while (node && node.parentElement !== stack) node = node.parentElement;
  return node instanceof HTMLElement ? node : null;
}

export function ComposerBannerStack({ children, className }: { children: ReactNode; className?: string }) {
  const { t } = useTranslation('chat');
  const stackRef = useRef<HTMLDivElement>(null);
  const [count, setCount] = useState(0);
  const [frontVariant, setFrontVariant] = useState<ComposerBannerVariant>('default');
  const [expanded, setExpanded] = useState(false);
  if (count < 2 && expanded) setExpanded(false);

  // Order and fold the banners on screen. Notices mount and unmount their
  // banners on their own, so the stack follows the DOM, not a list of props.
  useLayoutEffect(() => {
    const stack = stackRef.current;
    if (!stack) return undefined;
    const sync = () => {
      const banners = [...stack.querySelectorAll<HTMLElement>('[data-composer-banner]')];
      const ranked = banners
        .map((banner, index) => ({ banner, index, rank: Number(banner.dataset.rank ?? 2) }))
        .sort((a, b) => a.rank - b.rank || a.index - b.index);
      ranked.forEach(({ banner }, order) => {
        const holder = stackChildOf(stack, banner);
        if (holder) holder.style.order = String(order);
        if (order === 0) banner.setAttribute('data-front', '');
        else banner.removeAttribute('data-front');
        holder?.toggleAttribute('data-folded', order > 0);
      });
      setCount(ranked.length);
      setFrontVariant((ranked[0]?.banner.dataset.variant as ComposerBannerVariant | undefined) ?? 'default');
    };
    sync();
    const observer = new MutationObserver(sync);
    observer.observe(stack, { childList: true, subtree: true, attributes: true, attributeFilter: ['data-rank', 'data-variant'] });
    return () => observer.disconnect();
  }, []);

  return (
    <ComposerAttachment
      ref={stackRef}
      edge="top"
      elevated
      tone={frontVariant}
      data-composer-banner-stack=""
      data-empty={count === 0 ? '' : undefined}
      data-expanded={expanded ? '' : undefined}
      className={cn('flex min-w-0 flex-col', className)}
    >
      {children}
      {count > 1 && (
        <button
          type="button"
          onClick={() => setExpanded((open) => !open)}
          aria-expanded={expanded}
          className="cairnly-composer-banner-more order-[999] flex items-center gap-1 px-3 py-1 text-left text-xs text-muted-foreground hover:text-foreground"
        >
          {expanded ? t('composer_banners_fewer') : t('composer_banners_more', { count: count - 1 })}
          <ChevronDownIcon className={cn('size-3.5 transition-transform motion-reduce:transition-none', expanded && 'rotate-180')} aria-hidden />
        </button>
      )}
    </ComposerAttachment>
  );
}
