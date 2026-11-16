export function relativeTime(dateString: string | undefined): string {
  if (!dateString) return '';

  const date = new Date(dateString);
  const now = Date.now();
  const diffMs = now - date.getTime();
  const diffSec = Math.floor(diffMs / 1000);
  const diffMin = Math.floor(diffSec / 60);
  const diffHr = Math.floor(diffMin / 60);
  const diffDay = Math.floor(diffHr / 24);

  if (diffSec < 60) return 'Just now';
  if (diffMin < 60) return `${diffMin}m ago`;
  if (diffHr < 24) return `${diffHr}h ago`;
  if (diffDay < 7) return `${diffDay}d ago`;
  if (diffDay < 30) return `${Math.floor(diffDay / 7)}w ago`;
  return `${Math.floor(diffDay / 30)}mo ago`;
}

export type TimeCategory = 'Today' | 'Yesterday' | 'This Week' | 'Older';

export function getTimeCategory(dateString: string | undefined): TimeCategory {
  if (!dateString) return 'Older';

  const date = new Date(dateString);
  const now = new Date();

  const startOfToday = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  const startOfYesterday = new Date(startOfToday.getTime() - 86_400_000);
  const startOfWeek = new Date(startOfToday.getTime() - startOfToday.getDay() * 86_400_000);

  if (date >= startOfToday) return 'Today';
  if (date >= startOfYesterday) return 'Yesterday';
  if (date >= startOfWeek) return 'This Week';
  return 'Older';
}

export function groupByTime<T>(items: T[], getDate: (item: T) => string | undefined): Array<{ category: TimeCategory; items: T[] }> {
  const groups = new Map<TimeCategory, T[]>();
  const order: TimeCategory[] = ['Today', 'Yesterday', 'This Week', 'Older'];
  for (const cat of order) groups.set(cat, []);

  for (const item of items) {
    const cat = getTimeCategory(getDate(item));
    groups.get(cat)!.push(item);
  }

  return order
    .filter((cat) => groups.get(cat)!.length > 0)
    .map((category) => ({ category, items: groups.get(category)! }));
}
