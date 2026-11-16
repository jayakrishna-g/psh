import { useEffect, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { SparklesIcon } from 'lucide-react';
import { getElectronAPI } from '@/lib/rpc';
import { FEATURE_TOURS } from '@/features/onboarding/lib/tours';
import { cn } from '@/lib/utils';

const AUTO_DISMISS_MS = 4000;

export function FeatureTourGate() {
  const { t } = useTranslation('onboarding');
  const queryClient = useQueryClient();
  const [dismissed, setDismissed] = useState(false);
  const { data: onboarding } = useQuery({
    queryKey: ['feature-tours', 'onboarding-session'],
    queryFn: () => getElectronAPI().getOnboardingSession(),
    staleTime: 30_000,
  });

  const tour = useMemo(() => {
    if (!onboarding?.completedAt) return null;
    return FEATURE_TOURS.find((candidate) => {
      const seenAt = onboarding.state.tours.seen[candidate.id];
      const completedAt = onboarding.state.tours.completed[candidate.id];
      return !seenAt && !completedAt;
    }) ?? null;
  }, [onboarding]);

  useEffect(() => {
    if (!tour) return;
    const timer = setTimeout(() => setDismissed(true), AUTO_DISMISS_MS);
    return () => clearTimeout(timer);
  }, [tour]);

  useEffect(() => {
    if (!dismissed || !tour) return;
    const persist = async () => {
      try {
        await getElectronAPI().markTourSeen(tour.id, true);
        await queryClient.invalidateQueries({ queryKey: ['feature-tours', 'onboarding-session'] });
        await queryClient.invalidateQueries({ queryKey: ['developer', 'onboarding-session'] });
      } catch { /* best-effort */ }
    };
    void persist();
  }, [dismissed, tour, queryClient]);

  if (!tour || dismissed) return null;

  return (
    <div
      role="status"
      onClick={() => setDismissed(true)}
      className={cn(
        'fixed bottom-4 right-4 z-50 flex cursor-pointer items-center gap-3',
        'w-[min(20rem,calc(100vw-2rem))] rounded-lg border border-border/50',
        'bg-card/95 px-4 py-3 shadow-lg backdrop-blur-sm',
        'animate-in fade-in slide-in-from-bottom-2 duration-300',
      )}
    >
      <div className="flex size-8 shrink-0 items-center justify-center rounded-md bg-primary text-primary-foreground">
        <SparklesIcon className="size-4" />
      </div>
      <div className="min-w-0 flex-1">
        <p className="text-sm font-medium">{t('tour_welcome_title')}</p>
        <p className="text-xs text-muted-foreground">{t('tour_welcome_desc')}</p>
      </div>
    </div>
  );
}
