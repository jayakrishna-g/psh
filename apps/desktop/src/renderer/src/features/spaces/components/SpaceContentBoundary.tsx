import type { ReactNode } from 'react';
import { CircleAlert, Loader2, RefreshCw } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { useActiveSpace } from '@/providers/space-provider';
import { Alert, AlertDescription, AlertTitle } from '@/ui/alert';
import { Button } from '@/ui/button';

/** Unknown machine identity is not a disconnected machine. Never mount a
 * machine-owned view from the provider's temporary local layout placeholder. */
export function SpaceContentBoundary({ children, bypass = false }: { children: ReactNode; bypass?: boolean }) {
  const { isReady, isLoading, loadError, reloadSpaces } = useActiveSpace();
  const { t } = useTranslation('sidebar');
  if (isReady || bypass) return children;
  return <div className="mx-auto w-full max-w-lg p-6">
    <Alert role="status" aria-live="polite" aria-busy={isLoading}
      data-space-initialization={loadError ? 'error' : 'loading'}>
      {loadError ? <CircleAlert aria-hidden /> : <Loader2 aria-hidden className="animate-spin motion-reduce:animate-none" />}
      <AlertTitle>{t(loadError ? 'spaces_load_failed' : 'spaces_loading')}</AlertTitle>
      <AlertDescription className="flex flex-col gap-3">
        <p>{t(loadError ? 'spaces_load_failed_hint' : 'spaces_loading_hint')}</p>
        {loadError && <Button variant="outline" size="sm" className="self-start" disabled={isLoading}
          onClick={() => void reloadSpaces()}>
          <RefreshCw aria-hidden data-icon="inline-start" />{t('space_connection_retry')}
        </Button>}
      </AlertDescription>
    </Alert>
  </div>;
}
