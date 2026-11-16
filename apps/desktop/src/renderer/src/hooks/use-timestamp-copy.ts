import { useMemo } from 'react';
import { useTranslation } from 'react-i18next';
import type { TimestampCopy } from '@/lib/date';

/** Localized copy for `formatTimestamp` ("5m ago", "Yesterday 14:02"). */
export function useTimestampCopy(): TimestampCopy {
  const { t } = useTranslation('chat');
  return useMemo(
    () => ({
      justNow: t('timestamp_just_now'),
      minutesAgo: (count: number) => t('timestamp_minutes_ago', { count }),
      hoursAgo: (count: number) => t('timestamp_hours_ago', { count }),
      yesterday: (time: string) => t('timestamp_yesterday', { time }),
      today: (time: string) => t('timestamp_today', { time }),
    }),
    [t],
  );
}
