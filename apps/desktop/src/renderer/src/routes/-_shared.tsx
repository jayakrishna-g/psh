import { useTranslation } from 'react-i18next';

export function PendingSpinner() {
  return (
    <div className="flex h-screen items-center justify-center">
      <div className="animate-spin rounded-full h-8 w-8 border-2 border-primary border-t-transparent" />
    </div>
  );
}

export function NotFound() {
  const { t } = useTranslation('common');
  return (
    <div className="flex h-screen flex-col items-center justify-center gap-4">
      <h1 className="text-5xl font-bold text-muted-foreground/30">404</h1>
      <p className="text-base text-muted-foreground">{t('page_not_found')}</p>
      <a href="/" className="text-sm text-primary hover:underline">
        {t('go_back_home')}
      </a>
    </div>
  );
}

export function ErrorFallback({
  error,
  reset,
}: {
  error: unknown;
  reset?: () => void;
}) {
  const { t } = useTranslation('common');
  const message =
    error instanceof Error ? error.message : t('unexpected_error');

  return (
    <div className="flex h-screen flex-col items-center justify-center gap-4 p-8">
      <h1 className="text-xl font-bold text-destructive">{t('something_went_wrong')}</h1>
      <p className="text-sm text-muted-foreground max-w-md text-center">{message}</p>
      {reset && (
        <button onClick={reset} className="text-sm text-primary hover:underline">
          {t('try_again')}
        </button>
      )}
    </div>
  );
}
