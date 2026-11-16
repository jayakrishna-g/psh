import { useCallback, useMemo, useState, type ReactNode } from 'react';
import { useQuery } from '@tanstack/react-query';
import { useTranslation } from 'react-i18next';
import {
  AlertCircle,
  CalendarDays,
  Cookie,
  Cpu,
  Hash,
  Info,
  LogOut,
  Mail,
  MessageSquare,
  RefreshCw,
} from 'lucide-react';
import { Alert, AlertDescription, AlertTitle } from '@/ui/alert';
import { Avatar, AvatarFallback, AvatarImage } from '@/ui/avatar';
import { Button } from '@/ui/button';
import { SettingsRow, SettingsSection } from '@/features/settings/components/settings-layout';
import { useConfirmDialog } from '@/ui/confirm-dialog';
import { Skeleton } from '@/ui/skeleton';
import { queryKeys } from '@/lib/query-keys';
import { isChromeCookieImportSupported } from '@shared/profile-types';
import {
  getElectronAPI,
  type ChromeCookieImportResult,
  type DesktopProfileUser,
  type DesktopUsageMetrics,
} from '@/lib/rpc';
import { useUser } from '@/providers/host-state-provider';
import { settle } from '@/lib/settle';
import { UsageHeatmap, UsageHeatmapSkeleton } from './usage-heatmap';
import { formatTokens, parseDate } from '../lib/usage-format';

type ProfileUserLike = {
  id?: string | null;
  username?: string | null;
  email?: string | null;
  name?: string | null;
  display_name?: string | null;
  avatar_url?: string | null;
  created_at?: string | null;
};

type TranslateFn = (key: string, options?: Record<string, unknown>) => string;

function bestName(user: ProfileUserLike | null): string {
  return user?.display_name || user?.name || user?.username || user?.email || '';
}

function initialsFor(name: string): string {
  const value = name.trim();
  if (!value) return '?';
  const parts = value.split(/\s+/).filter(Boolean);
  if (parts.length >= 2) return `${parts[0]![0] ?? ''}${parts[1]![0] ?? ''}`.toUpperCase();
  return value.slice(0, 2).toUpperCase();
}

function formatNumber(value: number | null | undefined, locale: string): string | null {
  if (value == null) return null;
  return new Intl.NumberFormat(locale).format(value);
}

function formatDate(value: string, locale: string): string {
  return new Intl.DateTimeFormat(locale, {
    month: 'short',
    day: 'numeric',
  }).format(parseDate(value));
}

function formatMemberSince(value: string | null | undefined, locale: string): string | null {
  if (!value) return null;
  const date = parseDate(value);
  if (Number.isNaN(date.getTime())) return null;
  return new Intl.DateTimeFormat(locale, {
    year: 'numeric',
    month: 'long',
    day: 'numeric',
  }).format(date);
}

function usageStatus(
  metrics: DesktopUsageMetrics | null | undefined,
  t: TranslateFn,
): { title: string; detail: string } | null {
  if (!metrics || metrics.status === 'ready') return null;
  if (metrics.status === 'unauthenticated') {
    return {
      title: t('usage_unauthenticated_title'),
      detail: t('usage_unauthenticated_detail'),
    };
  }
  return {
    title: t('usage_error_title'),
    detail: metrics.error ?? t('usage_error_detail'),
  };
}

function cookieImportStatus(
  result: ChromeCookieImportResult | null,
  t: TranslateFn,
  locale: string,
): { title: string; detail: string; destructive: boolean } | null {
  if (!result) return null;
  if (result.status === 'success') {
    return {
      title: t('import_chrome_cookies_success_title'),
      detail: result.imported > 0
        ? t('import_chrome_cookies_success_detail', {
          count: formatNumber(result.imported, locale) ?? String(result.imported),
        })
        : t('import_chrome_cookies_empty_detail'),
      destructive: false,
    };
  }
  if (result.status === 'partial') {
    return {
      title: t('import_chrome_cookies_partial_title'),
      detail: t('import_chrome_cookies_partial_detail', {
        imported: formatNumber(result.imported, locale) ?? String(result.imported),
        failed: formatNumber(result.failed, locale) ?? String(result.failed),
        skipped: formatNumber(result.skipped, locale) ?? String(result.skipped),
      }),
      destructive: false,
    };
  }
  if (result.status === 'unsupported' || result.status === 'not_found') {
    return {
      title: t('import_chrome_cookies_unavailable_title'),
      detail: result.error ?? t('import_chrome_cookies_unknown_error'),
      destructive: true,
    };
  }
  return {
    title: t('import_chrome_cookies_error_title'),
    detail: result.error ?? t('import_chrome_cookies_unknown_error'),
    destructive: true,
  };
}

function UsageStat({
  icon,
  label,
  value,
  detail,
}: {
  icon: ReactNode;
  label: string;
  value: string;
  detail?: string | null;
}) {
  return (
    <div className="rounded-lg border border-border/50 bg-background/60 p-2.5">
      <div className="flex items-center gap-1.5 text-xs text-muted-foreground">
        {icon}
        <span className="truncate">{label}</span>
      </div>
      <div className="mt-1 min-w-0 truncate text-sm font-semibold tabular-nums text-foreground" title={value}>
        {value}
      </div>
      {detail ? <div className="mt-0.5 truncate text-xs text-muted-foreground">{detail}</div> : null}
    </div>
  );
}

function UsageStatSkeleton() {
  return (
    <div className="rounded-lg border border-border/60 bg-card p-2.5">
      <Skeleton className="h-3.5 w-16" />
      <Skeleton className="mt-1 h-5 w-12" />
      <Skeleton className="mt-1 h-2.5 w-14" />
    </div>
  );
}

export function ProfileSettingsSection() {
  const { t, i18n } = useTranslation('profile');
  const locale = i18n.language;
  const hostUser = useUser() as ProfileUserLike | null;
  const { confirm, confirmDialog } = useConfirmDialog();
  const [cookieImporting, setCookieImporting] = useState(false);
  const [cookieImportResult, setCookieImportResult] = useState<ChromeCookieImportResult | null>(null);

  const handleLogout = useCallback(async () => {
    const confirmed = await confirm({
      title: t('logout_confirm_title'),
      description: t('logout_confirm_body'),
      confirmLabel: t('log_out'),
      variant: 'destructive',
    });
    // Main owns the actual logout side-effects (revoke token, clear cookie,
    // navigate back to the login gate). We only fire the intent.
    if (confirmed) getElectronAPI().sendMessage({ type: 'logout' });
  }, [confirm, t]);

  const handleImportChromeCookies = useCallback(async () => {
    const confirmed = await confirm({
      title: t('import_chrome_cookies_confirm_title'),
      description: t('import_chrome_cookies_confirm_body'),
      confirmLabel: t('import_chrome_cookies'),
    });
    if (!confirmed) return;

    setCookieImporting(true);
    setCookieImportResult(null);
    const settled = await settle(async () => {
      setCookieImportResult(await getElectronAPI().importChromeCookies());
    });
    if (!settled.ok) {
      const error = settled.error;
      setCookieImportResult({
        ok: false,
        status: 'error',
        source: 'chrome',
        imported: 0,
        skipped: 0,
        failed: 0,
        error: error instanceof Error ? error.message : String(error),
      });
    }
    setCookieImporting(false);
  }, [confirm, t]);

  // Profile activity is expensive to compute (it scans all local chats), so
  // cache it indefinitely and only recompute when the user hits refresh.
  const profileQuery = useQuery({
    queryKey: queryKeys.profile(),
    queryFn: () => getElectronAPI().getProfile(),
    staleTime: Infinity,
    gcTime: Infinity,
    refetchOnWindowFocus: false,
    refetchOnMount: false,
  });

  const user = (profileQuery.data?.user as DesktopProfileUser | null | undefined) ?? hostUser;
  const metrics = profileQuery.data?.usage;
  const status = usageStatus(metrics, t);
  const name = bestName(user) || t('signed_in_user');
  const memberSince = useMemo(
    () => formatMemberSince(user?.created_at, locale),
    [user?.created_at, locale],
  );
  const period = metrics
    ? `${formatDate(metrics.from, locale)} – ${formatDate(metrics.to, locale)}`
    : t('last_365_days');
  const totals = metrics?.totals;
  const topModel = metrics?.topModel;
  const usageLoading = profileQuery.isLoading && !metrics;
  const cookieImport = cookieImportStatus(cookieImportResult, t, locale);
  // Hidden where the import cannot work (Windows App-Bound Encryption) rather
  // than offered and then failing for every user.
  const cookieImportSupported = isChromeCookieImportSupported(getElectronAPI().platform);

  return (
    <>
      <div className="flex w-full flex-col gap-8">
        <SettingsSection
          searchId="account-profile"
          title={t('title')}
          headerAction={(
            <Button
              type="button"
              variant="ghost"
              size="icon-xs"
              className="text-muted-foreground [&_svg]:size-3.5"
              onClick={() => void profileQuery.refetch()}
              disabled={profileQuery.isFetching}
              title={t('refresh')}
              aria-label={t('refresh')}
            >
              <RefreshCw className={profileQuery.isFetching ? 'animate-spin' : undefined} aria-hidden />
            </Button>
          )}
        >
          <div className="flex flex-wrap items-center gap-4 px-3 py-4 sm:px-4">
            <Avatar className="h-12 w-12 border border-border/70">
              {user?.avatar_url && <AvatarImage src={user.avatar_url} alt={name} />}
              <AvatarFallback className="text-base">{initialsFor(name)}</AvatarFallback>
            </Avatar>
            <div className="min-w-0 flex-1">
              <h1 className="truncate text-base font-semibold tracking-tight text-foreground">
                {name}
              </h1>
              <div className="mt-1 flex flex-wrap items-center gap-x-4 gap-y-1 text-xs text-muted-foreground">
                <span className="inline-flex min-w-0 items-center gap-1.5">
                  <Mail className="h-3.5 w-3.5 shrink-0" />
                  <span className="truncate">{user?.email || t('no_email')}</span>
                </span>
                {memberSince && (
                  <span className="inline-flex min-w-0 items-center gap-1.5">
                    <CalendarDays className="h-3.5 w-3.5 shrink-0" />
                    <span className="truncate">{t('member_since', { date: memberSince })}</span>
                  </span>
                )}
              </div>
            </div>
            <Button
              type="button"
              variant="outline"
              size="sm"
              className="text-muted-foreground hover:text-foreground"
              onClick={() => void handleLogout()}
            >
              <LogOut data-icon="inline-start" aria-hidden />
              {t('log_out')}
            </Button>
          </div>
          {cookieImportSupported && (
            <SettingsRow
              searchId="account-browser-data"
              title={t('browser_data')}
              description={t('import_chrome_cookies_confirm_body')}
              control={(
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  onClick={() => void handleImportChromeCookies()}
                  disabled={cookieImporting}
                >
                  {cookieImporting
                    ? <RefreshCw data-icon="inline-start" aria-hidden className="animate-spin" />
                    : <Cookie data-icon="inline-start" aria-hidden />}
                  {cookieImporting ? t('importing_chrome_cookies') : t('import_chrome_cookies')}
                </Button>
              )}
            >
              {cookieImport && (
                <Alert className="mt-3" variant={cookieImport.destructive ? 'destructive' : 'default'}>
                  {cookieImport.destructive ? <AlertCircle className="h-4 w-4" /> : <Cookie className="h-4 w-4" />}
                  <AlertTitle>{cookieImport.title}</AlertTitle>
                  <AlertDescription>{cookieImport.detail}</AlertDescription>
                </Alert>
              )}
            </SettingsRow>
          )}
        </SettingsSection>

        {profileQuery.isError && (
          <Alert variant="destructive">
            <AlertCircle className="h-4 w-4" />
            <AlertTitle>{t('refresh_failed')}</AlertTitle>
            <AlertDescription>
              {profileQuery.error instanceof Error ? profileQuery.error.message : String(profileQuery.error)}
            </AlertDescription>
          </Alert>
        )}

        <SettingsSection searchId="account-usage" title={t('usage')} description={period}>
          <div className="flex flex-col gap-3 px-3 py-4 sm:px-4">
            <div className="flex items-start gap-2 text-xs text-muted-foreground">
              <Info className="mt-0.5 h-3.5 w-3.5 shrink-0" />
              <span>{t('disclaimer')}</span>
            </div>

            {status && (
              <Alert>
                <AlertCircle className="h-4 w-4" />
                <AlertTitle>{status.title}</AlertTitle>
                <AlertDescription>{status.detail}</AlertDescription>
              </Alert>
            )}

            <div className="grid grid-cols-2 gap-2.5 md:grid-cols-4">
              {usageLoading ? (
                <>
                  <UsageStatSkeleton />
                  <UsageStatSkeleton />
                  <UsageStatSkeleton />
                  <UsageStatSkeleton />
                </>
              ) : (
                <>
                  <UsageStat
                    icon={<Hash className="h-3.5 w-3.5 shrink-0" />}
                    label={t('total_tokens')}
                    value={formatTokens(totals?.totalTokens, locale) ?? t('not_available')}
                    detail={totals?.turns != null ? t('turns', { value: formatNumber(totals.turns, locale) ?? '' }) : null}
                  />
                  <UsageStat
                    icon={<MessageSquare className="h-3.5 w-3.5 shrink-0" />}
                    label={t('chats')}
                    value={formatNumber(totals?.chats, locale) ?? t('not_available')}
                    detail={totals?.workspaces != null ? t('workspaces', { value: formatNumber(totals.workspaces, locale) ?? '' }) : null}
                  />
                  <UsageStat
                    icon={<CalendarDays className="h-3.5 w-3.5 shrink-0" />}
                    label={t('active_days')}
                    value={formatNumber(totals?.activeDays, locale) ?? t('not_available')}
                    detail={metrics ? t('day_window', { value: formatNumber(metrics.periodDays, locale) ?? '' }) : null}
                  />
                  <UsageStat
                    icon={<Cpu className="h-3.5 w-3.5 shrink-0" />}
                    label={t('top_model')}
                    value={topModel?.model ?? t('not_available')}
                    detail={topModel ? t('chats_count', { value: formatNumber(topModel.chatCount, locale) ?? '' }) : null}
                  />
                </>
              )}
            </div>

            {usageLoading ? <UsageHeatmapSkeleton /> : (
              <UsageHeatmap
                days={metrics?.dailyUsage ?? []}
                title={t('token_activity')}
                subtitle={t('token_activity_subtitle')}
                emptyLabel={t('no_usage')}
              />
            )}
          </div>
        </SettingsSection>
      </div>
      {confirmDialog}
    </>
  );
}
