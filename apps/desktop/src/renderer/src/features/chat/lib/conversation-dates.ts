function calendarDay(date: Date): number {
  return Date.UTC(date.getFullYear(), date.getMonth(), date.getDate());
}

/** Keep markers attached to existing rows so virtualized navigation indices stay stable. */
export function conversationDateMarkers(messages: readonly { id: string; createdAt?: string | null }[], enabled = true): Map<string, string> {
  const markers = new Map<string, string>();
  if (!enabled) return markers;
  let previous: number | undefined;
  for (const message of messages) {
    if (!message.createdAt) continue;
    const date = new Date(message.createdAt);
    if (Number.isNaN(date.getTime())) continue;
    const day = calendarDay(date);
    if (day !== previous) markers.set(message.id, message.createdAt);
    previous = day;
  }
  return markers;
}

export function conversationDateLabel(iso: string, locale: string, now = new Date()): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return '';
  const days = (calendarDay(date) - calendarDay(now)) / 86_400_000;
  if (days === 0 || days === -1) {
    const label = new Intl.RelativeTimeFormat(locale, { numeric: 'auto' }).format(days, 'day');
    return label.charAt(0).toLocaleUpperCase(locale) + label.slice(1);
  }
  return new Intl.DateTimeFormat(locale, {
    month: 'long', day: 'numeric', ...(date.getFullYear() !== now.getFullYear() ? { year: 'numeric' } : {}),
  }).format(date);
}
