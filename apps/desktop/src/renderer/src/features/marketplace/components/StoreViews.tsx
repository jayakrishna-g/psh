import { useEffect, useRef, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import type { IconType } from 'react-icons';
import { ChevronRightIcon, CircleCheckIcon, LoaderIcon, PlusIcon } from 'lucide-react';
import { Alert, AlertDescription } from '@/ui/alert';
import { Badge } from '@/ui/badge';
import { Button } from '@/ui/button';
import { EmptyState } from '@/ui/empty-state';
import { Skeleton } from '@/ui/skeleton';
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from '@/ui/tooltip';
import { cn } from '@/lib/utils';
import type {
  CatalogMcpItem,
  CatalogSkillItem,
  InstalledCatalogItem,
} from '@/features/marketplace/lib/catalog';
import { WORKSPACE_COLOR_CLASSES } from '@/features/workspace/lib/workspace-icon-registry';
import type { WorkspaceColorId } from '@shared/workspace-appearance';
import {
  compactCount,
  isAifCatalogPlaceholder,
  isInlineImageIcon,
  monogramInitials,
  monogramTone,
  skillFallbackSubtitle,
} from '@/features/marketplace/lib/store';
import type { CatalogErrors } from '@/features/marketplace/hooks/use-catalog';

type Translate = (key: string, options?: Record<string, unknown>) => string;

function textValue(value: unknown, fallback = ''): string {
  return typeof value === 'string' && value.trim() ? value.trim() : fallback;
}

/**
 * A skill's second line: its description, else who publishes it and how many
 * installs it has (skills.sh sends no descriptions), else a plain notice.
 */
export function skillSubtitle(item: CatalogSkillItem, t: Translate, locale?: string): string {
  return textValue(item.description)
    || skillFallbackSubtitle(item, (count) => t('installs_count', { count, formatted: compactCount(count, locale) }))
    || t('description_unavailable');
}

/** An MCP server's second line: its description, else its author, else a plain notice. */
export function mcpSubtitle(item: CatalogMcpItem, t: Translate): string {
  const author = textValue(item.author);
  return textValue(item.description)
    || (author && !isAifCatalogPlaceholder(author) ? author : '')
    || t('description_unavailable');
}

// Shared by real rows and their loading skeletons, so nothing shifts when data arrives.
const STORE_ROW_LIST_CLASS = 'grid gap-x-8 gap-y-1 md:grid-cols-2';
const STORE_ROW_CLASS = 'flex min-w-0 items-center gap-3 rounded-xl px-3 py-3';
const STORE_ROW_BODY_CLASS = 'flex min-w-0 flex-1 items-center gap-3.5';

/** Display name for any Store item, with the generic MCP placeholder localized. */
export function storeItemTitle(item: { display_name?: string; id: string }, t: Translate): string {
  const title = textValue(item.display_name, textValue(item.id, t('untitled')));
  return title === 'MCP server' || title === 'mcp-server' ? t('mcp_server') : title;
}

// Soft project-identity tints (tuned for light and dark), so items without an
// icon are told apart by color as well as initials.
const MONOGRAM_COLORS: WorkspaceColorId[] = ['teal', 'sky', 'indigo', 'violet', 'pink', 'orange', 'amber', 'green'];

/** An item's inline image icon on a neutral tile, or a tinted two-letter monogram. Never loads from the network. */
export function StoreIcon({
  name,
  icon,
  className,
}: {
  name: string;
  icon?: string | null;
  className?: string;
}) {
  if (isInlineImageIcon(icon)) {
    // Logos stand on their own, like app icons: no tile or border around them
    // (many avatars are already a filled square, which would read as a square
    // inside a square). They sit a little inside the same slot as a monogram so
    // rows stay aligned. The radius is only about 2px at row size, so square
    // logos keep their corners; object-contain means no logo is ever cropped.
    return (
      <span aria-hidden="true" className={cn('flex size-10 shrink-0 items-center justify-center', className)}>
        <img src={icon} alt="" className="size-[80%] rounded-[6%] object-contain" />
      </span>
    );
  }
  const tone = WORKSPACE_COLOR_CLASSES[MONOGRAM_COLORS[monogramTone(name, MONOGRAM_COLORS.length)]!];
  return (
    <span
      aria-hidden="true"
      className={cn(
        'flex size-10 shrink-0 items-center justify-center rounded-xl text-sm font-semibold',
        tone.tile,
        tone.text,
        className,
      )}
    >
      {monogramInitials(name)}
    </span>
  );
}

function InstalledLabel({ label }: { label: string }) {
  return (
    <span className="inline-flex shrink-0 items-center gap-1 text-xs text-muted-foreground">
      <CircleCheckIcon className="size-3.5" aria-hidden="true" />
      {label}
    </span>
  );
}

function UnavailableLabel({ label, reason }: { label: string; reason: string }) {
  return (
    <TooltipProvider>
      <Tooltip>
        <TooltipTrigger render={<span className="shrink-0 text-xs text-muted-foreground" />}>{label}</TooltipTrigger>
        <TooltipContent>{reason}</TooltipContent>
      </Tooltip>
    </TooltipProvider>
  );
}

function InstallButton({
  onInstall,
  label,
  disabledReason,
  iconOnly = false,
  hint,
}: {
  onInstall: () => void;
  label: string;
  /** Set while installs are paused, e.g. on a cached catalog. */
  disabledReason?: string;
  /** A quiet ``+`` for list rows; the label moves to the tooltip and accessible name. */
  iconOnly?: boolean;
  /** Tooltip for an enabled button, e.g. why an update is offered. */
  hint?: string;
}) {
  const button = (
    <Button
      size={iconOnly ? 'icon' : 'sm'}
      variant={iconOnly ? 'ghost' : 'outline'}
      className={iconOnly ? 'size-8 shrink-0 rounded-lg' : 'h-8 shrink-0 px-3'}
      aria-label={iconOnly ? label : undefined}
      disabled={Boolean(disabledReason)}
      onClick={(event) => {
        event.stopPropagation();
        onInstall();
      }}
    >
      <PlusIcon data-icon={iconOnly ? undefined : 'inline-start'} className={iconOnly ? 'size-4' : undefined} />
      {iconOnly ? null : label}
    </Button>
  );
  const tooltip = disabledReason ?? (iconOnly ? label : hint ?? null);
  if (!tooltip) return button;
  return (
    <TooltipProvider>
      <Tooltip>
        <TooltipTrigger
          render={
            disabledReason ? (
              <span className="inline-flex shrink-0" tabIndex={0} onClick={(event) => event.stopPropagation()}>{button}</span>
            ) : button
          }
        />
        <TooltipContent>{tooltip}</TooltipContent>
      </Tooltip>
    </TooltipProvider>
  );
}

export function SkillAction({
  item,
  installed,
  update,
  onInstall,
  installDisabledReason,
  iconOnly,
}: {
  item: CatalogSkillItem;
  installed: boolean;
  /** A newer (or, after a rollback, different) approved version than the one installed. */
  update?: 'update_available' | 'different_version' | 'unverified';
  onInstall: () => void;
  installDisabledReason?: string;
  iconOnly?: boolean;
}) {
  const { t } = useTranslation('marketplace');
  if (update) {
    // Why it's offered goes in the tooltip: inline, the long sentence
    // squeezed the row's name and description out in the two-column grid.
    return (
      <InstallButton
        onInstall={onInstall}
        label={t(update === 'unverified' ? 'use_approved_version' : 'update')}
        disabledReason={installDisabledReason}
        hint={t(update)}
      />
    );
  }
  if (installed) return <InstalledLabel label={t('filter_installed')} />;
  if (!item.installable) return <UnavailableLabel label={t('unavailable')} reason={t('missing_install_reference')} />;
  return <InstallButton onInstall={onInstall} label={t('install')} disabledReason={installDisabledReason} iconOnly={iconOnly} />;
}

export function McpAction({
  item,
  installed,
  onInstall,
  installDisabledReason,
  iconOnly,
}: {
  item: CatalogMcpItem;
  installed: boolean;
  onInstall: () => void;
  installDisabledReason?: string;
  iconOnly?: boolean;
}) {
  const { t } = useTranslation('marketplace');
  // Runtime-managed servers are switched on by the runtime, not installed.
  const runtimeManaged = item.runtime_managed === true || item.enabled_by_default === true || item.readonly === true;
  const unavailable = item.installable === false || (runtimeManaged && item.enabled === false);
  if (installed) return <InstalledLabel label={t('filter_installed')} />;
  if (runtimeManaged && !unavailable) return <InstalledLabel label={t('enabled')} />;
  if (unavailable) {
    return <UnavailableLabel label={t('unavailable')} reason={item.unavailable_reason || t('mcp_runtime_enabled_tooltip')} />;
  }
  return <InstallButton onInstall={onInstall} label={t('install')} disabledReason={installDisabledReason} iconOnly={iconOnly} />;
}

/** One Store row: icon, name, one-line description, and an action. */
export function StoreRow({
  title,
  icon,
  description,
  action,
  onOpen,
  recommended = false,
}: {
  title: string;
  icon?: string | null;
  description: string;
  action: ReactNode;
  onOpen: () => void;
  /** A small "Recommended" mark after the name. */
  recommended?: boolean;
}) {
  const { t } = useTranslation('marketplace');
  return (
    <li className={cn(STORE_ROW_CLASS, 'transition-colors hover:bg-hover')}>
      <button
        type="button"
        onClick={onOpen}
        aria-label={t('view_details_for', { title })}
        // The subtitle is cut to one line; hovering shows all of it.
        title={description}
        className={cn(STORE_ROW_BODY_CLASS, 'rounded-md text-left focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-ring')}
      >
        <StoreIcon name={title} icon={icon} />
        <span className="flex min-w-0 flex-1 flex-col gap-0.5">
          <span className="flex min-w-0 items-center gap-1.5">
            <span className="truncate text-sm font-medium leading-snug">{title}</span>
            {recommended ? (
              <Badge variant="outline" className="shrink-0 px-1.5 py-0 text-2xs font-normal text-muted-foreground">
                {t('row_recommended')}
              </Badge>
            ) : null}
          </span>
          <span className="truncate text-sm leading-snug text-muted-foreground">{description}</span>
        </span>
      </button>
      {action}
    </li>
  );
}

export function StoreRowList({ id, children }: { id?: string; children: ReactNode }) {
  return <ul id={id} className={STORE_ROW_LIST_CLASS}>{children}</ul>;
}

export function SkillRows({
  items,
  isInstalled,
  updateFor,
  onInstall,
  onOpen,
  installDisabledReason,
}: {
  items: CatalogSkillItem[];
  isInstalled: (item: CatalogSkillItem) => boolean;
  updateFor?: (item: CatalogSkillItem) => 'update_available' | 'different_version' | 'unverified' | undefined;
  onInstall: (item: CatalogSkillItem) => void;
  onOpen: (item: CatalogSkillItem) => void;
  /** Why this row can't be installed right now (installs paused, folder name taken). */
  installDisabledReason?: (item: CatalogSkillItem) => string | undefined;
}) {
  const { t, i18n } = useTranslation('marketplace');
  return (
    <StoreRowList>
      {items.map((item) => (
        <StoreRow
          key={item.id}
          title={storeItemTitle(item, t)}
          icon={item.icon}
          description={skillSubtitle(item, t, i18n.language)}
          recommended={item.recommended === true}
          action={(
            <SkillAction
              item={item}
              installed={isInstalled(item)}
              update={updateFor?.(item)}
              onInstall={() => onInstall(item)}
              installDisabledReason={installDisabledReason?.(item)}
              iconOnly
            />
          )}
          onOpen={() => onOpen(item)}
        />
      ))}
    </StoreRowList>
  );
}

export function McpRows({
  items,
  isInstalled,
  onInstall,
  onOpen,
  installDisabledReason,
}: {
  items: CatalogMcpItem[];
  isInstalled: (item: CatalogMcpItem) => boolean;
  onInstall: (item: CatalogMcpItem) => void;
  onOpen: (item: CatalogMcpItem) => void;
  installDisabledReason?: string;
}) {
  const { t } = useTranslation('marketplace');
  return (
    <StoreRowList>
      {items.map((item) => (
        <StoreRow
          key={item.id}
          title={storeItemTitle(item, t)}
          icon={item.icon}
          description={mcpSubtitle(item, t)}
          action={(
            <McpAction
              item={item}
              installed={isInstalled(item)}
              onInstall={() => onInstall(item)}
              installDisabledReason={installDisabledReason}
              iconOnly
            />
          )}
          onOpen={() => onOpen(item)}
        />
      ))}
    </StoreRowList>
  );
}

/** A titled group of rows (one per catalog: skills.sh, the MCP Registry). */
export function StoreGroup({
  id,
  title,
  count,
  children,
}: {
  id: string;
  title: string;
  count?: number | null;
  children: ReactNode;
}) {
  const headingId = `marketplace-group-${id}`;
  return (
    <section className="flex flex-col gap-2" aria-labelledby={headingId}>
      <div className="flex items-baseline gap-2 border-b pb-1">
        <h2 id={headingId} className="text-sm font-semibold">{title}</h2>
        {count != null ? (
          <span className="text-xs tabular-nums text-muted-foreground">{count.toLocaleString()}</span>
        ) : null}
      </div>
      {children}
    </section>
  );
}

export function StoreEmpty({
  icon,
  title,
  description,
}: {
  icon: IconType;
  title: string;
  description?: string;
}) {
  return (
    <EmptyState
      icon={icon}
      title={title}
      description={description}
      className="min-h-48 rounded-xl border border-dashed"
    />
  );
}

export function StoreRowSkeletons({ count = 6 }: { count?: number }) {
  const { t } = useTranslation('marketplace');
  return (
    <div>
      <span className="sr-only">{t('loading_catalog')}</span>
      <ul className={STORE_ROW_LIST_CLASS} aria-hidden="true">
        {Array.from({ length: count }, (_, index) => (
          <li key={index} className={STORE_ROW_CLASS}>
            <div className={STORE_ROW_BODY_CLASS}>
              <Skeleton className="size-10 shrink-0 rounded-xl" />
              <div className="flex min-w-0 flex-1 flex-col gap-2">
                <Skeleton className="h-4 w-1/2" />
                <Skeleton className="h-3.5 w-5/6" />
              </div>
            </div>
            <Skeleton className="size-8 shrink-0 rounded-lg" />
          </li>
        ))}
      </ul>
    </div>
  );
}

export function localizeScope(scope: string, t: Translate): string {
  if (scope === 'workspace') return t('scope_workspace');
  if (scope === 'global') return t('scope_global');
  if (scope === 'runtime') return t('scope_runtime');
  if (scope === 'default') return t('scope_default');
  // A location the runtime couldn't place: say nothing rather than "unknown".
  if (scope === 'unknown' || !scope) return '';
  return scope;
}

/** How many installed items show before "Show all": three rows of the two-column list. */
export const INSTALLED_PREVIEW_COUNT = 6;

/**
 * What's installed in this project and globally, in the same rows as the
 * Store lists: name, its description (else where it's installed), and the
 * location on the right. The first few always show; "Show all" lists the rest.
 */
export function InstalledStrip({
  items,
  iconFor,
  onOpen,
  updateFor,
  onUpdate,
  updateDisabledReason,
}: {
  items: InstalledCatalogItem[];
  iconFor?: (item: InstalledCatalogItem) => string | null | undefined;
  onOpen: (item: InstalledCatalogItem) => void;
  /** A reviewed skill with a newer (or, after a rollback, different) approved version. */
  updateFor?: (item: InstalledCatalogItem) => 'update_available' | 'different_version' | undefined;
  onUpdate?: (item: InstalledCatalogItem) => void;
  updateDisabledReason?: string;
}) {
  const { t } = useTranslation('marketplace');
  const [expanded, setExpanded] = useState(false);
  const sectionRef = useRef<HTMLElement>(null);
  if (items.length === 0) return null;
  const updates = updateFor ? items.filter((item) => updateFor(item)).length : 0;
  const collapsible = items.length > INSTALLED_PREVIEW_COUNT;
  const visible = expanded ? items : items.slice(0, INSTALLED_PREVIEW_COUNT);
  const toggle = () => {
    // Collapsing from deep in a long list would leave the viewport below the
    // section; bring its heading back into view first.
    const section = sectionRef.current;
    if (expanded && section && section.getBoundingClientRect().top < 0) {
      section.scrollIntoView?.({ block: 'start' });
    }
    setExpanded(!expanded);
  };
  return (
    <section ref={sectionRef} className="flex flex-col gap-2" aria-labelledby="marketplace-installed-title">
      <div className="flex items-center justify-between gap-3 border-b pb-1">
        <h2 id="marketplace-installed-title" className="flex items-baseline gap-1.5 text-sm font-semibold">
          {t('filter_installed')}
          <span className="text-xs font-normal tabular-nums text-muted-foreground">{items.length.toLocaleString()}</span>
          {updates > 0 ? (
            <span className="text-xs font-normal text-muted-foreground">
              {'· '}{t('installed_updates_count', { count: updates, formatted: updates.toLocaleString() })}
            </span>
          ) : null}
        </h2>
        {collapsible ? (
          <button
            type="button"
            onClick={toggle}
            aria-expanded={expanded}
            aria-controls="marketplace-installed-list"
            className="-mr-1.5 flex items-center gap-1 rounded-md px-1.5 py-0.5 text-xs text-muted-foreground transition-colors hover:text-foreground focus:outline-hidden focus-visible:ring-2 focus-visible:ring-ring"
          >
            {expanded ? t('installed_show_less') : t('installed_show_all', { count: items.length })}
            <ChevronRightIcon
              aria-hidden="true"
              className={cn('size-3.5 shrink-0 transition-transform', expanded && 'rotate-90')}
            />
          </button>
        ) : null}
      </div>
      <StoreRowList id="marketplace-installed-list">
        {visible.map((item) => {
          const title = storeItemTitle(item, t);
          const scope = localizeScope(item.scope, t);
          const description = textValue(item.description);
          const update = updateFor?.(item);
          return (
            <StoreRow
              key={item.id}
              title={title}
              icon={iconFor?.(item)}
              // The second line is what the skill does; with no description it
              // says where it's installed instead (and the right side stays empty),
              // else a plain notice, so every row keeps two lines.
              description={description || scope || t('description_unavailable')}
              // An update takes the location label's place.
              action={update && onUpdate ? (
                <InstallButton
                  onInstall={() => onUpdate(item)}
                  label={t('update')}
                  hint={t(update)}
                  disabledReason={updateDisabledReason}
                />
              ) : description && scope
                ? <span className="shrink-0 text-xs text-muted-foreground">{scope}</span>
                : null}
              onOpen={() => onOpen(item)}
            />
          );
        })}
      </StoreRowList>
    </section>
  );
}

/** Loads the next page of skills.sh skills or Registry servers as the list scrolls into view. */
export function CommunityInfiniteLoader({
  kind = 'skills',
  loading,
  hasMore,
  failed = false,
  onLoadMore,
}: {
  /** What the rows are, for the button's label. */
  kind?: 'skills' | 'mcp';
  loading: boolean;
  hasMore: boolean;
  /** The last page failed: stop auto-loading and offer a manual retry. */
  failed?: boolean;
  onLoadMore: () => void;
}) {
  const { t } = useTranslation('marketplace');
  const sentinelRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const sentinel = sentinelRef.current;
    if (!sentinel || !hasMore || loading || failed || typeof IntersectionObserver === 'undefined') return;
    const observer = new IntersectionObserver(
      ([entry]) => {
        if (entry?.isIntersecting) onLoadMore();
      },
      { rootMargin: '480px 0px' },
    );
    observer.observe(sentinel);
    return () => observer.disconnect();
  }, [hasMore, loading, failed, onLoadMore]);

  if (!hasMore && !loading) return null;
  return (
    <div ref={sentinelRef} className="flex min-h-12 items-center justify-center" aria-live="polite">
      <Button variant="ghost" size="sm" disabled={loading} onClick={onLoadMore}>
        {loading ? <LoaderIcon size="1em" className="animate-spin" data-icon="inline-start" /> : null}
        {loading
          ? t(kind === 'mcp' ? 'loading_more_mcp_servers' : 'loading_more_skills')
          : failed ? t('retry_load_more_skills') : t(kind === 'mcp' ? 'load_more_mcp_servers' : 'load_more_skills')}
      </Button>
    </div>
  );
}

export function StoreErrorBanners({ errors }: { errors: CatalogErrors }) {
  const { t } = useTranslation('marketplace');
  const banners = [
    errors.skills ? { key: 'skills', text: t('skills_sh_unavailable', { message: errors.skills }) } : null,
    errors.mcp ? { key: 'mcp', text: t('mcp_registry_unavailable', { message: errors.mcp }) } : null,
    errors.installed ? { key: 'installed', text: t('installed_items_unavailable', { message: errors.installed }) } : null,
  ].filter((banner): banner is { key: string; text: string } => Boolean(banner));
  if (banners.length === 0) return null;
  return (
    <div className="flex flex-col gap-2">
      {banners.map((banner) => (
        <Alert key={banner.key} variant="destructive" className="py-2 text-xs">
          <AlertDescription className="text-xs">{banner.text}</AlertDescription>
        </Alert>
      ))}
    </div>
  );
}
