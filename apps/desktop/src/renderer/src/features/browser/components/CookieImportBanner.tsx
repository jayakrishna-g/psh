import { useSyncExternalStore } from 'react';
import { useTranslation } from 'react-i18next';
import { KeyRoundIcon, LoaderIcon, XIcon } from 'lucide-react';
import { Button } from '@/ui/button';
import { cn } from '@/lib/utils';
import {
  dismissCookieImportBanner,
  ensureCookieImportBannerQueried,
  getCookieImportBannerState,
  runCookieImport,
  subscribeCookieImportBanner,
} from '../lib/cookie-import-banner-store';

/**
 * A slim, dismissible strip offering a one-time Chrome cookie import so the user
 * lands already signed in. Shown until they import or dismiss; the choice is
 * persisted, and all open browser tabs share one banner via the store.
 */
export function CookieImportBanner() {
  const { t } = useTranslation('chat');
  const state = useSyncExternalStore(subscribeCookieImportBanner, getCookieImportBannerState);
  ensureCookieImportBannerQueried();

  if (state.phase === 'hidden') return null;

  const isError = state.phase === 'error';
  const isBusy = state.phase === 'importing';
  const message = state.messageKey
    ? t(state.messageKey, state.messageVars)
    : t('browser_cookie_import_prompt');

  return (
    <div
      className={cn(
        'flex items-center gap-2 border-b px-3 py-1.5 text-xs',
        isError
          ? 'border-destructive/30 bg-destructive/10 text-destructive'
          : 'border-border bg-primary/5 text-foreground',
      )}
    >
      {isBusy ? (
        <LoaderIcon className="h-3.5 w-3.5 shrink-0 animate-spin text-muted-foreground" />
      ) : (
        <KeyRoundIcon className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
      )}
      <span className="min-w-0 flex-1 truncate">
        {isBusy ? t('browser_cookie_importing') : message}
      </span>

      {state.phase === 'prompt' && (
        <Button
          variant="secondary"
          size="sm"
          className="h-6 shrink-0 px-2 text-xs"
          onClick={() => { void runCookieImport(); }}
        >
          {t('browser_cookie_import_action')}
        </Button>
      )}
      {isError && (
        <Button
          variant="secondary"
          size="sm"
          className="h-6 shrink-0 px-2 text-xs"
          onClick={() => { void runCookieImport(); }}
        >
          {t('browser_cookie_import_retry')}
        </Button>
      )}
      {state.phase !== 'importing' && state.phase !== 'done' && (
        <Button
          variant="ghost"
          size="icon"
          className="h-6 w-6 shrink-0"
          title={t('browser_cookie_import_dismiss')}
          onClick={dismissCookieImportBanner}
        >
          <XIcon className="h-3 w-3" />
        </Button>
      )}
    </div>
  );
}
