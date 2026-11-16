import { useTranslation } from 'react-i18next';
import {
  DownloadIcon,
  ExternalLinkIcon,
  PackageIcon,
  PlugIcon,
  ShieldCheckIcon,
} from 'lucide-react';
import { Badge } from '@/ui/badge';
import { Button } from '@/ui/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/ui/dialog';
import { ScrollArea } from '@/ui/scroll-area';
import { Separator } from '@/ui/separator';
import type {
  CatalogItem,
  InstalledCatalogItem,
} from '@/features/marketplace/lib/catalog';
import { localizeScope } from '@/features/marketplace/components/StoreViews';
import { isAifCatalogPlaceholder } from '@/features/marketplace/lib/store';
import { getElectronAPI } from '@/lib/rpc';

type DetailItem = CatalogItem | InstalledCatalogItem;
type Translate = (key: string, options?: Record<string, unknown>) => string;

function isInstalledItem(item: DetailItem): item is InstalledCatalogItem {
  return item.kind === 'installed-skill' || item.kind === 'installed-mcp';
}

function textValue(value: unknown, fallback = ''): string {
  return typeof value === 'string' && value.trim() ? value.trim() : fallback;
}

function formatInstalls(value: number | undefined): string | null {
  if (value == null) return null;
  return value.toLocaleString();
}

function displayTitle(item: DetailItem, t: Translate): string {
  const title = textValue(item.display_name, item.id);
  return title === 'MCP server' || title === 'mcp-server' ? t('mcp_server') : title;
}

function displayType(item: DetailItem, t: Translate): string {
  if (isInstalledItem(item)) return item.kind === 'installed-mcp' ? t('installed_mcp_server') : t('installed_skill');
  if (item.kind === 'mcp-server') return t('mcp_server');
  if (item.source === 'community') return item.verified ? t('community_skill_official_source') : t('community_skill');
  return item.is_official ? t('official_skill') : t('community_skill');
}

function sourceLabel(item: CatalogItem, t: Translate): string {
  if (item.kind === 'skill') {
    if (item.source === 'yaml') return item.vercel_repo || item.package || t('official_skills_catalog');
    if (item.source === 'aif') return item.path || t('aif_catalog');
    return item.publisher || item.author || item.item_id;
  }
  if (item.kind === 'mcp-server') {
    return item.registry_source || item.repository_url || item.website_url || item.url || item.endpoint_url || item.command || item.source || t('mcp_catalog');
  }
  return t('mcp_catalog');
}

function authorLabel(item: CatalogItem, t: Translate): string | null {
  const localizeCatalogAuthor = (value: string | null | undefined) =>
    isAifCatalogPlaceholder(value) ? t('aif_catalog') : value || null;
  if (item.kind === 'skill') return localizeCatalogAuthor(item.author || item.publisher);
  if (item.kind === 'mcp-server') return localizeCatalogAuthor(item.author);
  return null;
}

function detailStats(item: DetailItem, t: Translate): Array<{ label: string; value: string | null }> {
  if (isInstalledItem(item)) {
    return [
      { label: t('row_type'), value: displayType(item, t) },
      { label: t('row_scope'), value: localizeScope(item.scope, t) },
    ];
  }

  if (item.kind === 'skill') {
    return [
      { label: t('row_type'), value: displayType(item, t) },
      { label: t('row_store_type'), value: item.source === 'community' ? t('group_skills_sh') : null },
      { label: t('row_recommended'), value: item.recommended ? t('yes') : null },
      { label: t('row_downloads'), value: item.downloads?.toLocaleString() ?? null },
      { label: t('row_installs'), value: formatInstalls(item.installs) },
      { label: t('row_version'), value: item.version ?? null },
      { label: t('row_category'), value: item.category ?? null },
    ];
  }

  return [
    { label: t('row_type'), value: displayType(item, t) },
    { label: t('row_store_type'), value: item.source === 'mcp-registry' ? t('group_mcp_registry') : null },
    { label: t('row_recommended'), value: item.recommended ? t('yes') : null },
    { label: t('row_downloads'), value: item.downloads?.toLocaleString() ?? null },
    { label: t('row_status'), value: item.registry_status ?? (item.enabled === false ? t('unavailable') : item.enabled ? t('enabled') : null) },
    { label: t('row_transport'), value: item.transport ?? null },
    { label: t('row_category'), value: item.category ?? null },
  ];
}

function detailRows(item: DetailItem, t: Translate): Array<{ label: string; value: string | null }> {
  if (isInstalledItem(item)) {
    return [{ label: t('row_source_path'), value: item.source_path ?? null }];
  }

  if (item.kind === 'skill') {
    const isCommunitySkill = item.source === 'community';
    return [
      { label: t('row_author'), value: isCommunitySkill ? null : authorLabel(item, t) },
      { label: t('row_source'), value: sourceLabel(item, t) },
      { label: t('row_setup_instructions'), value: item.setup_instructions ?? null },
      { label: t('row_source_type'), value: item.sourceType ?? null },
      { label: t('row_official_source'), value: isCommunitySkill ? (item.verified ? t('yes') : t('no')) : null },
      { label: t('row_package'), value: item.package ?? null },
      { label: t('row_install_method'), value: item.install_method ?? null },
      { label: t('row_install_reference'), value: item.vercel_repo || item.path || item.item_id },
      { label: t('row_entrypoint'), value: item.entrypoint ?? null },
      { label: t('row_dependencies'), value: item.dependsOn?.length ? item.dependsOn.join(', ') : null },
      { label: t('row_duplicate_listing'), value: item.isDuplicate ? t('yes') : null },
    ];
  }

  return [
    { label: t('row_author'), value: authorLabel(item, t) },
    { label: t('row_source'), value: item.source || sourceLabel(item, t) },
    { label: t('row_setup_instructions'), value: item.setup_instructions ?? null },
    { label: t('row_registry'), value: item.registry_source ?? null },
    { label: t('row_registry_name'), value: item.registry_name ?? null },
    { label: t('row_repository'), value: item.repository_url ?? null },
    { label: t('row_website'), value: item.website_url ?? null },
    { label: t('row_managed_by_runtime'), value: item.runtime_managed ? t('yes') : null },
    { label: t('row_enabled_by_default'), value: item.enabled_by_default ? t('yes') : null },
    { label: t('row_readonly'), value: item.readonly ? t('yes') : null },
    { label: t('row_unavailable_reason'), value: item.unavailable_reason ?? null },
    { label: t('row_endpoint'), value: item.url || item.endpoint_url || null },
    { label: t('row_command'), value: item.command ?? null },
    { label: t('row_args'), value: item.args?.length ? item.args.join(' ') : null },
    { label: t('row_install_hint'), value: item.install_hint ?? null },
  ];
}

function detailTags(item: DetailItem): string[] {
  if (isInstalledItem(item)) return [];
  return item.tags ?? [];
}

function detailExternalUrl(item: DetailItem): string | null {
  if (isInstalledItem(item)) return null;
  const value = item.kind === 'skill'
    ? item.url || item.installUrl
    : item.website_url || item.repository_url || item.url || item.endpoint_url;
  if (!value) return null;
  try {
    const parsed = new URL(value);
    return parsed.protocol === 'http:' || parsed.protocol === 'https:' ? parsed.toString() : null;
  } catch {
    return null;
  }
}

function DetailRow({ label, value }: { label: string; value: string }) {
  return (
    <div className="min-w-0 rounded-lg bg-muted/40 px-3 py-2.5">
      <dt className="text-xs text-muted-foreground">{label}</dt>
      <dd className="mt-1 wrap-break-word text-sm text-foreground">{value}</dd>
    </div>
  );
}

function DetailStat({ label, value }: { label: string; value: string }) {
  return (
    <div className="min-w-0">
      <dt className="text-xs text-muted-foreground">{label}</dt>
      <dd className="mt-1 truncate text-sm font-medium text-foreground">{value}</dd>
    </div>
  );
}

export function CatalogDetailDialog({
  item,
  installed = false,
  onClose,
  onInstall,
  installDisabledReason,
}: {
  item: DetailItem | null;
  /** The listing is already installed (e.g. opened from an Installed chip). */
  installed?: boolean;
  onClose: () => void;
  onInstall: (item: CatalogItem) => void;
  installDisabledReason?: string;
}) {
  const { t } = useTranslation('marketplace');
  if (!item) return null;

  const title = displayTitle(item, t);
  const description = textValue(item.description);
  const stats = detailStats(item, t).filter((row): row is { label: string; value: string } => Boolean(row.value));
  const rows = detailRows(item, t).filter((row): row is { label: string; value: string } => Boolean(row.value));
  const tags = detailTags(item);
  const externalUrl = detailExternalUrl(item);
  const isInstalled = installed || isInstalledItem(item);
  const runtimeManaged = !isInstalled && item.kind === 'mcp-server' && (
    item.runtime_managed === true ||
    item.enabled_by_default === true ||
    item.readonly === true
  );
  const runtimeUnavailable = runtimeManaged && item.enabled === false;
  const installUnavailable = !isInstalled && item.kind === 'mcp-server' && item.installable === false;
  const canInstall =
    !installDisabledReason &&
    !isInstalled &&
    !runtimeManaged &&
    !(item.kind === 'skill' && !item.installable) &&
    !(item.kind === 'mcp-server' && item.installable === false);
  const isMcp = item.kind === 'mcp-server' || item.kind === 'installed-mcp';
  const Icon = isMcp ? PlugIcon : PackageIcon;
  const source = isInstalled ? null : sourceLabel(item, t);

  return (
    <Dialog open onOpenChange={(open) => { if (!open) onClose(); }}>
      <DialogContent className="max-h-[85vh] max-w-3xl gap-0 overflow-hidden p-0">
        <DialogHeader className="px-6 pb-5 pt-6 text-left">
          <div className="flex min-w-0 items-start gap-4 pr-8">
            <div className="flex size-14 shrink-0 items-center justify-center rounded-xl border bg-muted/50">
              <Icon className="size-6 text-muted-foreground" aria-hidden="true" />
            </div>
            <div className="min-w-0 flex-1">
              <div className="flex min-w-0 flex-wrap items-center gap-2">
                <DialogTitle className="min-w-0 truncate text-lg leading-tight">{title}</DialogTitle>
                <Badge variant="outline" className="shrink-0 font-normal">
                  {displayType(item, t)}
                </Badge>
                {!isInstalled && item.kind === 'skill' && item.is_official ? (
                  <Badge variant="secondary" className="shrink-0 gap-1 border-0">
                    <ShieldCheckIcon size="1em" data-icon="inline-start" aria-hidden="true" />
                    {t('official')}
                  </Badge>
                ) : null}
                {isInstalled ? <Badge variant="secondary">{t('filter_installed')}</Badge> : null}
              </div>
              <DialogDescription className="mt-1 truncate">
                {source || displayType(item, t)}
              </DialogDescription>
            </div>
          </div>
        </DialogHeader>

        <Separator />

        <ScrollArea className="max-h-[62vh]">
          <div className="flex flex-col gap-6 px-6 py-5">
            <section className="flex flex-col gap-2" aria-labelledby="marketplace-detail-about">
              <h3 id="marketplace-detail-about" className="text-sm font-semibold">{t('about')}</h3>
              <p className="whitespace-pre-wrap text-sm leading-6 text-muted-foreground">
                {description || t('description_unavailable')}
              </p>
            </section>

            {stats.length > 0 ? (
              <dl className="grid grid-cols-2 gap-4 rounded-xl border bg-card px-4 py-3 sm:grid-cols-3">
                {stats.map((stat) => (
                  <DetailStat key={`${stat.label}:${stat.value}`} label={stat.label} value={stat.value} />
                ))}
              </dl>
            ) : null}

            {tags.length > 0 ? (
              <section className="flex flex-col gap-2" aria-labelledby="marketplace-detail-tags">
                <h3 id="marketplace-detail-tags" className="text-sm font-semibold">{t('tags')}</h3>
                <div className="flex flex-wrap gap-1.5">
                  {tags.map((tag) => <Badge key={tag} variant="outline" className="font-normal">{tag}</Badge>)}
                </div>
              </section>
            ) : null}

            {rows.length > 0 ? (
              <section className="flex flex-col gap-3" aria-labelledby="marketplace-detail-details">
                <h3 id="marketplace-detail-details" className="text-sm font-semibold">{t('details')}</h3>
                <dl className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                  {rows.map((row) => <DetailRow key={`${row.label}:${row.value}`} label={row.label} value={row.value} />)}
                </dl>
              </section>
            ) : null}
          </div>
        </ScrollArea>

        <Separator />

        <DialogFooter className="gap-2 px-6 py-4 sm:justify-end sm:space-x-0">
          {installDisabledReason && <p className="mr-auto self-center text-xs text-muted-foreground">{installDisabledReason}</p>}
          {externalUrl ? (
            <Button
              variant="ghost"
              size="sm"
              className="sm:mr-auto"
              onClick={() => void getElectronAPI().openExternalUrl(externalUrl)}
            >
              <ExternalLinkIcon size="1em" data-icon="inline-start" />
              {t('view_source')}
            </Button>
          ) : null}
          <Button variant="outline" size="sm" onClick={onClose}>{t('close')}</Button>
          {!isInstalled ? (
            <Button
              size="sm"
              disabled={!canInstall}
              onClick={() => {
                if (canInstall) onInstall(item);
              }}
            >
              {canInstall ? <DownloadIcon size="1em" data-icon="inline-start" /> : null}
              {runtimeUnavailable || installUnavailable ? t('unavailable') : runtimeManaged ? t('enabled') : t('get')}
            </Button>
          ) : null}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
