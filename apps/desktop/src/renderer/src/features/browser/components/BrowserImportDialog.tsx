import { useEffect, useId, useRef, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useTranslation } from 'react-i18next';
import { CheckIcon, ClockIcon, DownloadIcon, StarIcon } from 'lucide-react';
import { getElectronAPI } from '@/lib/rpc';
import { Button } from '@/ui/button';
import { Checkbox } from '@/ui/checkbox';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/ui/dialog';
import type { BrowserImportRequest } from '@shared/browser-import-types';

type Props = {
  initialKind: 'bookmarks' | 'history' | 'all';
  onClose: () => void;
};

export function BrowserImportDialog({ initialKind, onClose }: Props) {
  const { t, i18n } = useTranslation('chat');
  const api = getElectronAPI();
  const client = useQueryClient();
  const id = useId();
  const [source, setSource] = useState('file');
  const [choices, setChoices] = useState({
    bookmarks: initialKind !== 'history',
    history: initialKind !== 'bookmarks',
  });
  const mounted = useRef(true);
  const pendingToken = useRef<string | null>(null);
  const profiles = useQuery({
    queryKey: ['browser-import-profiles'],
    queryFn: () => api.getBrowserImportProfiles(),
    staleTime: 0,
  });
  const prepare = useMutation({
    mutationFn: (request: BrowserImportRequest) =>
      api.prepareBrowserImport(request),
    onSuccess: (preview) => {
      if (!preview) return;
      if (mounted.current) pendingToken.current = preview.token;
      else void api.cancelBrowserImport(preview.token).catch(() => {});
    },
  });
  const apply = useMutation({
    mutationFn: (token: string) => api.applyBrowserImport(token),
    onSuccess: () => {
      pendingToken.current = null;
      void client.invalidateQueries({ queryKey: ['browser-library'] });
    },
  });
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      if (pendingToken.current)
        void api.cancelBrowserImport(pendingToken.current).catch(() => {});
    };
  }, [api]);
  const reset = () => {
    if (pendingToken.current)
      void api.cancelBrowserImport(pendingToken.current).catch(() => {});
    pendingToken.current = null;
    prepare.reset();
    apply.reset();
  };
  const chooseSource = (value: string) => {
    reset();
    setSource(value);
    const profile = profiles.data?.find((item) => item.id === value);
    if (!profile) return;
    let bookmarks = choices.bookmarks && profile.bookmarks;
    let history = choices.history && profile.history;
    if (!bookmarks && !history) {
      bookmarks = profile.bookmarks;
      history = profile.history;
    }
    setChoices({ bookmarks, history });
  };
  const preview = prepare.data;
  const result = apply.data;
  const busy = prepare.isPending || apply.isPending;
  const error = apply.error ?? prepare.error;
  const profile = profiles.data?.find((item) => item.id === source);
  const number = (value: number) => value.toLocaleString(i18n.language);
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open && !busy) onClose();
      }}
    >
      <DialogContent
        data-browser-import
        aria-busy={busy}
        showCloseButton={!busy}
        onEscapeKeyDown={(event) => {
          if (busy) event.preventDefault();
        }}
        onPointerDownOutside={(event) => {
          if (busy) event.preventDefault();
        }}
        className="max-h-[calc(100vh-2rem)] w-[calc(100vw-2rem)] max-w-md overflow-y-auto rounded-lg transition-none"
      >
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2">
            {result ? (
              <CheckIcon className="h-4 w-4" />
            ) : (
              <DownloadIcon className="h-4 w-4" />
            )}
            {t(result ? 'browser_import_complete' : 'browser_import_title')}
          </DialogTitle>
          <DialogDescription>
            {t(
              result
                ? 'browser_import_complete_description'
                : 'browser_import_description',
            )}
          </DialogDescription>
        </DialogHeader>
        {result ? (
          <div data-import-complete role="status" className="space-y-3 text-sm">
            <dl className="grid grid-cols-[1fr_auto] gap-x-4 gap-y-2 rounded-lg border border-border p-3">
              <dt>{t('browser_import_bookmarks_added')}</dt>
              <dd className="tabular-nums">{number(result.bookmarksAdded)}</dd>
              <dt>{t('browser_import_history_added')}</dt>
              <dd className="tabular-nums">{number(result.historyAdded)}</dd>
              <dt>{t('browser_import_history_updated')}</dt>
              <dd className="tabular-nums">{number(result.historyUpdated)}</dd>
              <dt>{t('browser_import_duplicates')}</dt>
              <dd className="tabular-nums">{number(result.duplicates)}</dd>
              {result.skipped > 0 && (
                <>
                  <dt>{t('browser_import_skipped')}</dt>
                  <dd className="tabular-nums">{number(result.skipped)}</dd>
                </>
              )}
            </dl>
            {result.historyOmitted > 0 && (
              <p className="text-xs text-muted-foreground">
                {t('browser_import_history_omitted', {
                  count: result.historyOmitted,
                })}
              </p>
            )}
          </div>
        ) : preview ? (
          <div data-import-preview className="space-y-3">
            <p className="wrap-break-word text-sm font-medium">{preview.source}</p>
            <div className="grid grid-cols-2 gap-3">
              <div className="rounded-lg border border-border p-3">
                <StarIcon className="mb-2 h-4 w-4 text-muted-foreground" />
                <span
                  data-import-preview-bookmarks
                  className="block text-xl font-semibold tabular-nums"
                >
                  {number(preview.bookmarks)}
                </span>
                <span className="text-xs text-muted-foreground">
                  {t('browser_bookmarks')}
                </span>
              </div>
              <div className="rounded-lg border border-border p-3">
                <ClockIcon className="mb-2 h-4 w-4 text-muted-foreground" />
                <span
                  data-import-preview-history
                  className="block text-xl font-semibold tabular-nums"
                >
                  {number(preview.history)}
                </span>
                <span className="text-xs text-muted-foreground">
                  {t('browser_import_history_pages')}
                </span>
              </div>
            </div>
            {!preview.bookmarks && !preview.history && (
              <p role="status" className="text-sm">
                {t('browser_import_empty')}
              </p>
            )}
            {preview.skipped > 0 && (
              <p className="text-xs text-muted-foreground">
                {t('browser_import_invalid_rows', { count: preview.skipped })}
              </p>
            )}
            <p className="text-xs leading-relaxed text-muted-foreground">
              {t('browser_import_merge_description')}
            </p>
          </div>
        ) : (
          <form
            id={`${id}-form`}
            className="space-y-4"
            onSubmit={(event) => {
              event.preventDefault();
              prepare.mutate(
                source === 'file'
                  ? { source: 'file', ...choices }
                  : { source: 'profile', profileId: source, ...choices },
              );
            }}
          >
            <div className="space-y-1.5">
              <label htmlFor={`${id}-source`} className="text-xs font-medium">
                {t('browser_import_source')}
              </label>
              <select
                id={`${id}-source`}
                value={source}
                disabled={busy}
                onChange={(event) => chooseSource(event.target.value)}
                className="w-full rounded-md border border-input bg-background px-3 py-2 text-sm outline-hidden focus-visible:ring-2 focus-visible:ring-ring"
              >
                <option value="file">{t('browser_import_from_file')}</option>
                {!!profiles.data?.length && (
                  <optgroup label={t('browser_import_installed_browsers')}>
                    {profiles.data.map((item) => (
                      <option key={item.id} value={item.id}>
                        {item.browser} · {item.name}
                      </option>
                    ))}
                  </optgroup>
                )}
              </select>
              {profiles.isPending && (
                <p className="text-xs text-muted-foreground">
                  {t('browser_import_finding_profiles')}
                </p>
              )}
              {profiles.isError ? (
                <p role="alert" className="text-xs text-muted-foreground">
                  {t('browser_import_profiles_error')}{' '}
                  <button
                    type="button"
                    onClick={() => void profiles.refetch()}
                    className="underline"
                  >
                    {t('retry')}
                  </button>
                </p>
              ) : (
                !profiles.isPending &&
                !profiles.data?.length && (
                  <p className="text-xs text-muted-foreground">
                    {t('browser_import_no_profiles')}
                  </p>
                )
              )}
            </div>
            <fieldset disabled={busy} className="space-y-2">
              <legend className="mb-2 text-xs font-medium">
                {t('browser_import_choose_data')}
              </legend>
              <label
                htmlFor={`${id}-bookmarks`}
                className="flex items-center gap-2 text-sm"
              >
                <Checkbox
                  id={`${id}-bookmarks`}
                  checked={choices.bookmarks}
                  disabled={busy || (source !== 'file' && !profile?.bookmarks)}
                  onCheckedChange={(value) => {
                    reset();
                    setChoices({ ...choices, bookmarks: value === true });
                  }}
                />
                {t('browser_bookmarks')}
              </label>
              <label
                htmlFor={`${id}-history`}
                className="flex items-center gap-2 text-sm"
              >
                <Checkbox
                  id={`${id}-history`}
                  checked={choices.history}
                  disabled={busy || (source !== 'file' && !profile?.history)}
                  onCheckedChange={(value) => {
                    reset();
                    setChoices({ ...choices, history: value === true });
                  }}
                />
                {t('browser_history')}
              </label>
            </fieldset>
            <p className="text-xs leading-relaxed text-muted-foreground">
              {t(
                source === 'file'
                  ? 'browser_import_file_formats'
                  : 'browser_import_profile_hint',
              )}
            </p>
          </form>
        )}
        {error && (
          <p
            data-import-error
            role="alert"
            className="wrap-break-word text-xs text-destructive"
          >
            {error.message}
          </p>
        )}
        {!result && (
          <p className="text-xs leading-relaxed text-muted-foreground">
            {t('browser_import_limits')}
          </p>
        )}
        <DialogFooter className="gap-2 sm:gap-0">
          {result ? (
            <Button data-import-done onClick={onClose}>
              {t('browser_import_done')}
            </Button>
          ) : (
            <>
              <Button
                variant="ghost"
                disabled={busy}
                onClick={preview ? reset : onClose}
              >
                {t(preview ? 'browser_import_back' : 'browser_cancel')}
              </Button>
              {preview ? (
                <Button
                  data-apply-import
                  disabled={busy || (!preview.bookmarks && !preview.history)}
                  onClick={() => apply.mutate(preview.token)}
                >
                  {t(
                    apply.isPending
                      ? 'browser_import_applying'
                      : 'browser_import_apply',
                  )}
                </Button>
              ) : (
                <Button
                  data-prepare-import
                  type="submit"
                  form={`${id}-form`}
                  disabled={
                    busy ||
                    (!choices.bookmarks && !choices.history) ||
                    (source !== 'file' && !profile)
                  }
                >
                  {t(
                    prepare.isPending
                      ? 'browser_import_reading'
                      : source === 'file'
                        ? 'browser_import_choose_file'
                        : 'browser_import_preview',
                  )}
                </Button>
              )}
            </>
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
