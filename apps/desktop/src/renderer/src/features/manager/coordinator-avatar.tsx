import { cn } from '@/lib/utils';
import { CoordinatorIcon } from './coordinator-icon';

export function CoordinatorAvatar({ className }: { className?: string }) {
  return (
    <span data-coordinator-avatar aria-hidden className={cn(
      'flex size-10 shrink-0 items-center justify-center rounded-2xl bg-primary/10 text-primary',
      className,
    )}>
      <CoordinatorIcon className="size-1/2" strokeWidth={1.75} />
    </span>
  );
}
