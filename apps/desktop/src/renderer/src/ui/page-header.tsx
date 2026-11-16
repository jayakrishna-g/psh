/**
 * PageHeader — the canonical top bar for full-page routes (Settings,
 * Marketplace, MCP, Developer, Profile, Workspace wizards). Matches the chat
 * top bar: a draggable region and the sidebar-reopen control shown while the
 * sidebar is collapsed, with no separator line over the content. Composes
 * shadcn primitives; not a parallel wrap.
 *
 * Layout:
 *   [⤺ sidebar] [← back]  Title      [description]        [actions →]
 *
 * Spacing: the title sits 12px in (`px-3`), and every page's body starts 24px
 * in (`px-6`) at any window width, so a page's content has one left edge
 * wherever it is opened from. Full-bleed regions (a list beside a detail, a
 * log viewer) keep their own edges.
 */

import { ArrowLeftIcon } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { useMemo, type ReactNode } from 'react';
import { cn } from '@/lib/utils';
import { Button } from '@/ui/button';
import { SidebarReopenControl } from '@/shell/SidebarReopenControl';
import { shouldUseCustomTitleBar } from '@/shell/custom-title-bar';
import { useDesktopTitleBarSlot } from '@/shell/desktop-titlebar-slot';

type PageHeaderProps = {
  title: string;
  description?: string;
  action?: ReactNode;
  onBack?: () => void;
  className?: string;
};

export function PageHeader({
  title,
  description,
  action,
  onBack,
  className,
}: PageHeaderProps) {
  const { t } = useTranslation('common');
  const customTitleBar = shouldUseCustomTitleBar();
  const titlebarSlot = useMemo(
    () => (customTitleBar ? { title, titleLabel: title } : null),
    [customTitleBar, title],
  );
  const titlebarContent = useDesktopTitleBarSlot(titlebarSlot);

  if (customTitleBar && !description && !action && !onBack) return titlebarContent;

  return (
    <header
      className={cn(
        'drag sticky top-0 z-10 flex h-10 shrink-0 items-center gap-2 bg-background px-3',
        className,
      )}
    >
      {titlebarContent}
      <SidebarReopenControl />
      {onBack ? (
        <Button
          variant="ghost"
          size="icon"
          className="-ml-1 h-7 w-7"
          onClick={onBack}
          aria-label={t('back')}
        >
          <ArrowLeftIcon className="h-3.5 w-3.5" />
        </Button>
      ) : null}
      <div className="flex min-w-0 flex-1 items-baseline gap-3">
        {!customTitleBar ? (
          <h1 className="truncate text-sm font-medium text-foreground">{title}</h1>
        ) : null}
        {description ? (
          <p className="truncate text-xs text-muted-foreground">{description}</p>
        ) : null}
      </div>
      {action ? <div className="flex shrink-0 items-center gap-2">{action}</div> : null}
    </header>
  );
}
