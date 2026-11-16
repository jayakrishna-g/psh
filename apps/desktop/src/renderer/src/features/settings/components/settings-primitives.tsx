import { Fragment, type ReactNode } from 'react';
import { CheckIcon, CircleAlertIcon } from 'lucide-react';
import { cn } from '@/lib/utils';

/**
 * The top of a settings page that has page-wide actions (refresh, rescan…).
 * The breadcrumb already names the page, so the title is for screen readers
 * only and the line carries the page's description and its actions, in the
 * quiet style of a T3 Code settings group header.
 */
export function SectionHeading({
  title,
  description,
  actions,
}: {
  title: string;
  description?: ReactNode;
  actions?: ReactNode;
  /** Kept for callers; the page's own gap now spaces the heading. */
  parentGap?: number;
}) {
  return (
    <div className="flex min-h-7 items-start justify-between gap-4 px-3 sm:px-4" data-settings-heading>
      <h2 className="sr-only">{title}</h2>
      {description ? <p className="max-w-2xl pt-1 text-xs leading-normal text-muted-foreground/80">{description}</p> : <span />}
      {actions && <div className="flex shrink-0 items-center gap-2">{actions}</div>}
    </div>
  );
}

export type SettingsActionMessage = {
  ok: boolean;
  message: string;
  at: number;
};

export function SettingsInlineMessage({ message }: { message: SettingsActionMessage | null }) {
  if (!message) return null;
  return (
    <div
      role={message.ok ? 'status' : 'alert'}
      className={cn(
        'flex items-start gap-2 rounded-md border px-3 py-2 text-xs',
        message.ok
          ? 'border-success/20 bg-success/5 text-success'
          : 'border-destructive/20 bg-destructive/5 text-destructive',
      )}
    >
      {message.ok ? (
        <CheckIcon className="mt-0.5 h-3.5 w-3.5 shrink-0" />
      ) : (
        <CircleAlertIcon className="mt-0.5 h-3.5 w-3.5 shrink-0" />
      )}
      <span className="min-w-0 flex-1 whitespace-pre-wrap wrap-break-word">{message.message}</span>
    </div>
  );
}

/** A bordered group of settings rows. */
export function SettingsCard({ className, children }: { className?: string; children: ReactNode }) {
  return (
    <section className={cn('overflow-hidden rounded-xl border border-border/60 bg-card/40 text-foreground shadow-xs', className)}>
      {children}
    </section>
  );
}

export function SettingsCardHeader({
  title,
  description,
  actions,
  className,
}: {
  title: ReactNode;
  description?: ReactNode;
  actions?: ReactNode;
  className?: string;
}) {
  return (
    <div className={cn('flex flex-wrap items-start justify-between gap-3 border-b border-border/50 px-3 py-3 sm:px-4', className)}>
      <div className="min-w-0 space-y-1">
        <h3 className="text-sm font-medium text-foreground">{title}</h3>
        {description && <p className="max-w-xl text-xs leading-normal text-muted-foreground/80">{description}</p>}
      </div>
      {actions && <div className="flex shrink-0 flex-wrap items-center gap-2">{actions}</div>}
    </div>
  );
}

/**
 * Label/value pairs, two pairs per row when there is room. Each label column
 * is as wide as its longest label, so labels never wrap and values align.
 */
export function MetaList({ items, className }: {
  items: Array<{ label: string; value: ReactNode; title?: string; mono?: boolean }>;
  className?: string;
}) {
  return (
    <dl className={cn(
      'grid grid-cols-[max-content_minmax(0,1fr)] gap-x-4 gap-y-2 text-xs',
      'sm:grid-cols-[max-content_minmax(0,1fr)_max-content_minmax(0,1fr)]',
      className,
    )}>
      {items.map((item) => (
        <Fragment key={item.label}>
          <dt className="text-muted-foreground">{item.label}</dt>
          <dd className={cn('min-w-0 truncate text-foreground', item.mono && 'font-mono')} title={item.title}>
            {item.value}
          </dd>
        </Fragment>
      ))}
    </dl>
  );
}
