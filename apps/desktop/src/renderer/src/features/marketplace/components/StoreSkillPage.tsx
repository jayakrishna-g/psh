import type { ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { ArrowUpRightIcon, ChevronRightIcon } from 'lucide-react';
import { Badge } from '@/ui/badge';
import { cn } from '@/lib/utils';
import { getElectronAPI } from '@/lib/rpc';
import type { CatalogSkillItem } from '@/features/marketplace/lib/catalog';
import { compactCount, isAifCatalogPlaceholder, skillDeveloper, skillFallbackSubtitle, skillSourceUrl, skillTagline } from '@/features/marketplace/lib/store';
import { SkillAction, StoreIcon, storeItemTitle } from './StoreViews';

/** A skill's own Store page: header, about and information. */
export function StoreSkillPage({
  item,
  installed,
  update,
  onBack,
  onInstall,
  installDisabledReason,
}: {
  item: CatalogSkillItem;
  installed: boolean;
  update?: 'update_available' | 'different_version' | 'unverified';
  onBack: () => void;
  onInstall: (item: CatalogSkillItem) => void;
  installDisabledReason?: string;
}) {
  const { t, i18n } = useTranslation('marketplace');
  const title = storeItemTitle(item, t);
  const description = item.description?.trim() ?? '';
  // skills.sh sends no descriptions: say who publishes it and how widely it's used instead.
  const tagline = skillTagline(description) || skillFallbackSubtitle(
    item,
    (count) => t('installs_count', { count, formatted: compactCount(count, i18n.language) }),
  );
  const sourceUrl = skillSourceUrl(item);
  const sourceText = item.vercel_repo || item.package || item.path || item.item_id;
  const community = item.store_type === 'community' || item.source === 'community';
  const developer = skillDeveloper(item);
  const rows: Array<[string, ReactNode]> = [
    [t('row_developer'), isAifCatalogPlaceholder(developer) ? t('aif_catalog') : developer],
    [t('row_group'), community ? t('group_skills_sh') : null],
    [t('row_category'), item.category ? <span className="capitalize">{item.category}</span> : null],
    [t('row_license'), item.license ?? null],
    [t('row_version'), item.version ?? null],
    [
      t('row_source'),
      sourceUrl ? (
        <button
          type="button"
          onClick={() => void getElectronAPI().openExternalUrl(sourceUrl)}
          className="inline-flex max-w-full items-center gap-1 break-all text-left underline-offset-2 hover:underline"
        >
          {sourceText}
          <ArrowUpRightIcon className="size-3.5 shrink-0" aria-hidden="true" />
        </button>
      ) : sourceText,
    ],
    [t('row_downloads'), item.downloads != null ? <span className="tabular-nums">{item.downloads.toLocaleString()}</span> : null],
    [t('row_installs'), item.installs != null ? <span className="tabular-nums">{item.installs.toLocaleString()}</span> : null],
  ];
  const visibleRows = rows.filter(([, value]) => value != null && value !== '');

  return (
    <article className="flex flex-col gap-8">
      <nav aria-label={t('breadcrumb_aria')} className="flex min-w-0 items-center gap-1.5 text-sm text-muted-foreground">
        <button
          type="button"
          onClick={onBack}
          className="shrink-0 rounded-sm hover:text-foreground focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-ring"
        >
          {t('filter_skills')}
        </button>
        <ChevronRightIcon className="size-3.5 shrink-0" aria-hidden="true" />
        <span className="truncate text-foreground">{title}</span>
      </nav>

      <header className="flex flex-col gap-4">
        <StoreIcon name={title} icon={item.icon} className="size-16 rounded-2xl text-xl" />
        <div className="flex flex-wrap items-start justify-between gap-4">
          <div className="min-w-0">
            <h1 className="text-xl font-semibold leading-tight">{title}</h1>
            {tagline ? <p className="mt-1 text-sm text-muted-foreground">{tagline}</p> : null}
          </div>
          <SkillAction
            item={item}
            installed={installed}
            update={update}
            onInstall={() => onInstall(item)}
            installDisabledReason={installDisabledReason}
          />
        </div>
      </header>

      <section className="flex flex-col gap-2" aria-labelledby="skill-about-title">
        <h2 id="skill-about-title" className="text-sm font-semibold">{t('about')}</h2>
        <p className={cn('whitespace-pre-line text-sm leading-6', !description && 'text-muted-foreground')}>
          {description || t('description_unavailable')}
        </p>
        {item.tags.length ? (
          <div className="flex flex-wrap gap-1.5 pt-1">
            {item.tags.map((tag) => <Badge key={tag} variant="outline" className="font-normal">{tag}</Badge>)}
          </div>
        ) : null}
      </section>

      <section className="flex flex-col gap-2" aria-labelledby="skill-info-title">
        <h2 id="skill-info-title" className="border-b pb-2 text-sm font-semibold">{t('information')}</h2>
        <dl className="grid grid-cols-[minmax(7rem,max-content)_1fr] gap-x-8 gap-y-3 text-sm">
          {visibleRows.map(([label, value]) => (
            <div key={label} className="contents">
              <dt className="text-muted-foreground">{label}</dt>
              <dd className="min-w-0 wrap-break-word">{value}</dd>
            </div>
          ))}
        </dl>
      </section>
    </article>
  );
}
