/**
 * Format an ISO timestamp into a human-readable relative or absolute string.
 */
export type TimestampCopy = {
  justNow: string;
  minutesAgo: (count: number) => string;
  hoursAgo: (count: number) => string;
  yesterday: (time: string) => string;
  today: (time: string) => string;
};

const DEFAULT_TIMESTAMP_COPY: TimestampCopy = {
  justNow: 'just now',
  minutesAgo: (count) => `${count}m ago`,
  hoursAgo: (count) => `${count}h ago`,
  yesterday: (time) => `Yesterday ${time}`,
  today: (time) => `Today ${time}`,
};

function isSameCalendarDay(a: Date, b: Date): boolean {
  return (
    a.getDate() === b.getDate() &&
    a.getMonth() === b.getMonth() &&
    a.getFullYear() === b.getFullYear()
  );
}

export function formatTimestamp(
  isoString: string,
  copy: TimestampCopy = DEFAULT_TIMESTAMP_COPY,
): string {
  const date = new Date(isoString);
  if (isNaN(date.getTime())) return '';

  const now = new Date();
  const diffMs = now.getTime() - date.getTime();
  const diffSec = Math.floor(diffMs / 1000);
  const diffMin = Math.floor(diffSec / 60);
  const diffHour = Math.floor(diffMin / 60);

  if (diffSec < 60) return copy.justNow;
  if (diffMin < 60) return copy.minutesAgo(diffMin);

  const time = date.toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' });
  if (isSameCalendarDay(date, now) && diffHour >= 12) return copy.today(time);
  if (diffHour < 24) return copy.hoursAgo(diffHour);

  const yesterday = new Date(now);
  yesterday.setDate(yesterday.getDate() - 1);
  const isYesterday = isSameCalendarDay(date, yesterday);

  if (isYesterday) return copy.yesterday(time);

  const isSameYear = date.getFullYear() === now.getFullYear();
  const dateStr = date.toLocaleDateString(undefined, {
    month: 'short',
    day: 'numeric',
    ...(isSameYear ? {} : { year: 'numeric' }),
  });

  return `${dateStr} ${time}`;
}
