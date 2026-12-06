/**
 * Shared loading skeletons, error states, and overlay components.
 *
 * Used across routes and components to provide consistent loading/error UX.
 */

import React from 'react';
import { useTranslation } from 'react-i18next';
import { CircleAlertIcon, LoaderIcon, RefreshCwIcon } from 'lucide-react';
import { Skeleton } from './skeleton';
import { Button } from './button';
import { Alert, AlertTitle, AlertDescription } from './alert';
import { cn } from '@/lib/utils';
import type { RuntimeStatus } from 'cairnly-runtime-bindings/protocol';

// ---------------------------------------------------------------------------
// Runtime loading state — shown in content area while runtime initializes
// ---------------------------------------------------------------------------

const STATUS_MESSAGE_KEYS: Record<string, string> = {
  starting: 'runtime_starting',
  waiting_for_service: 'runtime_connecting_services',
  updating: 'runtime_updating',
};

export function RuntimeLoadingState({
  status,
  messageOverride,
  detail,
}: {
  status?: RuntimeStatus | string;
  messageOverride?: string | null;
  detail?: string | null;
}) {
  const { t } = useTranslation('common');
  const message = messageOverride || t((status && STATUS_MESSAGE_KEYS[status]) || 'runtime_initializing');
  const [showSlowMessage, setShowSlowMessage] = React.useState(false);

  React.useEffect(() => {
    const timer = setTimeout(() => setShowSlowMessage(true), 15_000);
    return () => clearTimeout(timer);
  }, []);

  return (
    <div className="flex-1 flex flex-col items-center justify-center gap-3 bg-background rounded-xl">
      <LoaderIcon className="h-8 w-8 animate-spin text-muted-foreground" />
      <p className="text-sm text-muted-foreground">{message}</p>
      {detail && detail !== message && (
        <p className="max-w-md text-center text-xs text-muted-foreground/70">
          {detail}
        </p>
      )}
      {showSlowMessage && (
        <p className="text-xs text-muted-foreground/70">
          {t('runtime_slow_setup')}
        </p>
      )}
    </div>
  );
}

// ---------------------------------------------------------------------------
// Chat shell skeleton — shown while chat data loads
// ---------------------------------------------------------------------------

/** Your message: a tinted bubble on the right, as messages sit by default. */
function UserMessageSkeleton({ width = 'w-56' }: { width?: string }) {
  return (
    <div className="mx-auto flex w-full max-w-chat justify-end px-2 pb-6">
      <Skeleton className={cn('h-10 max-w-[70%] rounded-2xl', width)} />
    </div>
  );
}

/** The assistant's turn: an optional folded-work line, then prose on the left. */
function AssistantMessageSkeleton({ work = false, lines = 3 }: { work?: boolean; lines?: number }) {
  const widths = ['w-full', 'w-[92%]', 'w-[78%]', 'w-[64%]'];
  return (
    <div className="mx-auto flex w-full max-w-chat flex-col gap-2 px-2 pb-6">
      {work && <Skeleton className="mb-1 h-4 w-40 rounded" />}
      {Array.from({ length: lines }, (_, i) => (
        <Skeleton key={i} className={cn('h-3 rounded', widths[i % widths.length])} />
      ))}
    </div>
  );
}

/**
 * The composer as it is now: one glass card (editor, then the mode and model
 * rail with the send button), and the git strip tucked under its bottom edge.
 */
function ComposerSkeleton({ topAccessory }: { topAccessory?: React.ReactNode }) {
  return (
    <div className="mx-auto mb-2 flex w-full max-w-chat flex-col px-2">
      {topAccessory}
      <div className="relative z-10 rounded-3xl border border-border/50 bg-background/60 p-1.5">
        <div className="px-3 pb-2 pt-3">
          <Skeleton className="h-4 w-2/5 rounded" />
        </div>
        <div className="flex items-center gap-2 px-2 pb-1">
          <Skeleton className="h-6 w-28 rounded-md" />
          <Skeleton className="h-6 w-24 rounded-md" />
          <div className="ml-auto flex items-center gap-2">
            <Skeleton className="size-7 rounded-full" />
            <Skeleton className="size-8 rounded-full" />
          </div>
        </div>
      </div>
      <div className="mx-5.5 -mt-6 flex items-center gap-3 rounded-b-2xl border border-t-0 border-border/50 px-3 pb-1.5 pt-8">
        <Skeleton className="h-4 w-44 rounded" />
        <Skeleton className="ml-auto h-4 w-20 rounded" />
      </div>
    </div>
  );
}

export function ChatShellSkeleton({ topAccessory }: { topAccessory?: React.ReactNode }) {
  return (
    <div className="relative flex flex-col flex-1 min-h-0">
      {/* Message area */}
      <div className="flex-1 overflow-hidden px-6 py-6 pb-4">
        <UserMessageSkeleton />
        <AssistantMessageSkeleton work lines={4} />
        <UserMessageSkeleton width="w-40" />
        <AssistantMessageSkeleton lines={3} />
      </div>
      <ComposerSkeleton topAccessory={topAccessory} />
    </div>
  );
}

// ---------------------------------------------------------------------------
// App shell skeleton — full page loading state with sidebar + content
// ---------------------------------------------------------------------------

/** A chat row as the sidebar draws it: project, chat name, branch. */
export function SidebarChatRowSkeleton() {
  return (
    <div aria-hidden className="flex flex-col gap-1.5 px-2.5 py-2">
      <Skeleton className="h-3 w-16 rounded motion-reduce:animate-none" />
      <Skeleton className="h-4 w-4/5 rounded motion-reduce:animate-none" />
      <Skeleton className="h-3 w-1/2 rounded motion-reduce:animate-none" />
    </div>
  );
}

export function AppShellSkeleton() {
  return (
    <div className="flex flex-col h-screen bg-sidebar text-foreground">
      <div className="flex flex-1 min-h-0">
        {/* Sidebar: the new-chat button, project rows, then chat rows */}
        <aside className="flex w-[248px] shrink-0 flex-col gap-3 overflow-hidden p-3">
          <Skeleton className="h-8 w-full rounded-md" />
          <div className="space-y-1.5">
            <Skeleton className="h-4 w-20 rounded" />
            <Skeleton className="h-7 w-full rounded-md" />
            <Skeleton className="h-7 w-full rounded-md" />
            <Skeleton className="h-7 w-3/4 rounded-md" />
          </div>
          <div className="flex flex-col gap-0.5">
            <Skeleton className="mb-1 h-4 w-14 rounded" />
            <SidebarChatRowSkeleton />
            <SidebarChatRowSkeleton />
            <SidebarChatRowSkeleton />
          </div>
        </aside>
        {/* Main: the title bar, then the page card with a chat's shape */}
        <main className="flex min-w-0 flex-1 flex-col gap-1 p-2 pl-0">
          <Skeleton className="h-10 w-full rounded-xl" />
          <div className="flex min-h-0 flex-1 flex-col overflow-hidden rounded-xl bg-background">
            <div className="flex-1 px-6 py-6">
              <UserMessageSkeleton />
              <AssistantMessageSkeleton work lines={3} />
            </div>
            <ComposerSkeleton />
          </div>
        </main>
      </div>
    </div>
  );
}

// ---------------------------------------------------------------------------
// Error states
// ---------------------------------------------------------------------------

export function ChatErrorState({
  error,
  onRetry,
}: {
  error: unknown;
  onRetry?: () => void;
}) {
  const { t } = useTranslation('common');
  const message = error instanceof Error ? error.message : t('failed_load_chat');
  return (
    <div className="flex-1 flex flex-col items-center justify-center gap-4 p-8 bg-background rounded-xl">
      <CircleAlertIcon className="h-10 w-10 text-destructive/60" />
      <div className="text-center max-w-md">
        <h3 className="text-base font-semibold mb-1">{t('something_went_wrong')}</h3>
        <p className="text-sm text-muted-foreground">{message}</p>
      </div>
      {onRetry && (
        <Button variant="outline" size="sm" onClick={onRetry} className="gap-2">
          <RefreshCwIcon className="h-3.5 w-3.5" />
          {t('try_again')}
        </Button>
      )}
    </div>
  );
}

export function AppErrorState({
  error,
  onRetry,
}: {
  error: unknown;
  onRetry?: () => void;
}) {
  const { t } = useTranslation('common');
  const message = error instanceof Error ? error.message : t('unexpected_error');
  return (
    <div className="flex-1 flex items-center justify-center p-8">
      <div className="max-w-md space-y-4">
        <Alert variant="destructive">
          <CircleAlertIcon className="h-4 w-4" />
          <AlertTitle>{t('application_error')}</AlertTitle>
          <AlertDescription>{message}</AlertDescription>
        </Alert>
        {onRetry && (
          <div className="flex justify-center">
            <Button variant="outline" size="sm" onClick={onRetry} className="gap-2">
              <RefreshCwIcon className="h-3.5 w-3.5" />
              {t('retry')}
            </Button>
          </div>
        )}
      </div>
    </div>
  );
}

// ---------------------------------------------------------------------------
// Workspace switching overlay
// ---------------------------------------------------------------------------

export function WorkspaceSwitchingOverlay() {
  const { t } = useTranslation('common');
  return (
    <div className="absolute inset-0 z-50 flex items-center justify-center bg-background/80 backdrop-blur-xs rounded-xl">
      <div className="flex flex-col items-center gap-3">
        <LoaderIcon className="h-6 w-6 animate-spin text-muted-foreground" />
        <p className="text-sm text-muted-foreground">{t('switching_workspace')}</p>
      </div>
    </div>
  );
}
