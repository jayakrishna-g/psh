import { lazy, Suspense, useEffect, useMemo, useRef, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { Loader2, RotateCw } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import type { ForceRestartSpaceRequest, SpaceSummary } from '@shared/space-types';
import { getElectronAPI } from '@/lib/rpc';
import { useUser } from '@/providers/host-state-provider';
import { Alert, AlertDescription, AlertTitle } from '@/ui/alert';
import { Button } from '@/ui/button';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/ui/dialog';
import { Separator } from '@/ui/separator';
import { useRemoteHostConnectionProgress } from '@/features/workspace/lib/remote-host-progress-store';
import { ForceRestartSpaceButton } from './ForceRestartSpaceButton';
import { settleSync } from '@/lib/settle';

// Lazy: shown only while an SSH Space asks for interactive authentication, and
// it brings xterm with it.
const SshConnectionTerminal = lazy(() =>
  import('@/features/workspace/components/SshConnectionTerminal').then((module) => ({ default: module.SshConnectionTerminal })),
);

/** Reads only the main process's current, account-scoped host log; never arbitrary files. */
export function SpaceConnectionLog({ space, attempt, pending }: {
  space: SpaceSummary; attempt: number; pending: boolean;
}) {
  const { t } = useTranslation('sidebar');
  const accountId = useUser()?.id;
  const progress = useRemoteHostConnectionProgress(space.hostId);
  const viewport = useRef<HTMLPreElement>(null);
  const following = useRef(true);
  const log = useQuery({
    queryKey: ['space-connection-log', accountId, space.id, attempt, space.generation],
    queryFn: async ({ signal }) => {
      const result = await getElectronAPI().readRemoteHostConnectionLog(space.hostId!);
      signal.throwIfAborted();
      return result;
    },
    enabled: Boolean(accountId && space.hostId), retry: false, gcTime: 0,
    refetchInterval: pending ? 1000 : false,
  });
  useEffect(() => {
    if (accountId && space.hostId) void log.refetch({ cancelRefetch: false });
  }, [accountId, space.hostId, progress?.updatedAt, pending, log.refetch]);
  const content = useMemo(() => log.data?.content.trim().split('\n').slice(-160).map(line => {
    const settled = settleSync(() => {
      const entry = JSON.parse(line);
      const detail = entry.detail ?? {};
      const message = detail.message ?? detail.diagnosticMessage ?? detail.content
        ?? (detail.status ? `${entry.event}: ${detail.status}` : entry.event);
      return `${entry.timestamp ?? ''}  ${String(message ?? '')}`;
    });
    return settled.ok ? settled.value : line;
  }).join('\n').slice(-64_000) || progress?.message || t(log.isError ? 'space_log_unavailable' : 'space_log_waiting'),
  [log.data?.content, log.isError, progress?.message, t]);
  useEffect(() => {
    if (following.current && viewport.current) viewport.current.scrollTop = viewport.current.scrollHeight;
  }, [content]);
  return <div className="flex min-h-0 flex-col gap-2">
    <span className="text-xs text-muted-foreground">{t('space_connection_log')}</span>
    <pre ref={viewport} role="log" aria-label={t('space_connection_log')} aria-live="off" tabIndex={0}
      onScroll={event => { const el = event.currentTarget; following.current = el.scrollHeight - el.scrollTop - el.clientHeight < 24; }}
      className="h-48 min-h-24 overflow-auto whitespace-pre-wrap break-all rounded-md bg-muted p-3 font-mono text-xs leading-relaxed text-foreground focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-ring">{content}</pre>
  </div>;
}

export function SpaceConnectionDialog({ space, attempt, pending, error, onRetry, onForceRestart, onClose }: {
  space: SpaceSummary; attempt: number; pending: boolean; error: string | null;
  onRetry: () => void; onClose: () => void;
  onForceRestart: (request: ForceRestartSpaceRequest) => Promise<void>;
}) {
  const { t } = useTranslation('sidebar');
  const { t: tc } = useTranslation('common');
  const { t: tw } = useTranslation('workspace');
  const progress = useRemoteHostConnectionProgress(space.hostId);
  const [authAttempt, setAuthAttempt] = useState(0);
  const [authError, setAuthError] = useState(false);
  const target = useMemo(() => space.connection ? { type: 'ssh' as const, sessionMode: 'authentication' as const, ...space.connection } : null,
    [space.connection?.host, space.connection?.user, space.connection?.port, space.connection?.identityFile, space.connection?.configAlias]);
  const authenticating = !pending && space.failure?.interactiveAuthRequired && target;
  return <Dialog open modal={Boolean(authenticating)} onOpenChange={open => { if (!open) onClose(); }}>
    <DialogContent data-space-connection-dialog={space.id} data-space-progress={authenticating ? undefined : 'true'}
      className="flex w-[calc(100vw-2rem)] max-w-xl max-h-[calc(100dvh-3rem)] flex-col gap-0 overflow-hidden p-0 motion-reduce:animate-none"
      onOpenAutoFocus={event => { if (!authenticating) event.preventDefault(); }}
      onCloseAutoFocus={event => { if (!authenticating) event.preventDefault(); }}
      onPointerDownOutside={event => event.preventDefault()}
      // Progress stays until the connection settles or the user closes it.
      // The switched-to page takes focus as it opens (its composer, or the
      // focus a keyboard switch restores), and focus leaving a non-modal
      // dialog would otherwise dismiss it before it can be read.
      onFocusOutside={event => event.preventDefault()}>
      <DialogHeader className="shrink-0 p-5 pr-12">
        <DialogTitle className="wrap-break-word">{t(space.connected ? 'space_open_title' : 'space_connect_title', { name: space.name })}</DialogTitle>
        <DialogDescription className="break-all">{space.connection ? `${space.connection.user}@${space.connection.host}` : space.name}</DialogDescription>
      </DialogHeader>
      <div className="flex min-h-0 flex-col gap-4 overflow-y-auto px-5 pb-5">
        {pending && <div role="status" className="flex items-center gap-2 text-sm">
          <Loader2 className="size-4 shrink-0 animate-spin motion-reduce:animate-none" aria-hidden />
          <span className="min-w-0 wrap-break-word">{space.connected ? t('space_activating_runtime') : progress?.message ?? t('space_connecting_runtime')}</span>
        </div>}
        {error && !authenticating && <Alert variant="destructive"><AlertTitle>{t('space_switch_failed')}</AlertTitle><AlertDescription>{error}</AlertDescription></Alert>}
        {authenticating && <div className="h-52 shrink-0 overflow-hidden rounded-md border">
          <Suspense fallback={null}>
            <SshConnectionTerminal key={authAttempt} target={target} state={authError ? 'error' : 'connecting'}
              statusLabel={tw(authError ? 'connection_failed' : 'ssh_authenticating')}
              connectingMessage={tw('ssh_terminal_connecting', { host: target.host })}
              authenticatedMessage={tw('ssh_terminal_authenticated')} connectedMessage={tw('ssh_terminal_ready')}
              exitedMessage={code => tw('ssh_terminal_exited', { code })} retryLabel={tw('retry')}
              onAuthenticated={onRetry} onExit={() => setAuthError(true)}
              onRetry={() => { setAuthError(false); setAuthAttempt(value => value + 1); }} />
          </Suspense>
        </div>}
        {!space.connected && <SpaceConnectionLog space={space} attempt={attempt} pending={pending} />}
        <p className="text-xs text-muted-foreground">{t('space_connection_auto_close')}</p>
      </div>
      <Separator />
      <DialogFooter className="shrink-0 p-4">
        <Button variant="ghost" onClick={onClose}>{tc('close')}</Button>
        <ForceRestartSpaceButton space={space} pending={pending} onRestart={onForceRestart} />
        {!pending && !authenticating && <Button onClick={onRetry}><RotateCw data-icon="inline-start" />{t('space_retry_connection')}</Button>}
      </DialogFooter>
    </DialogContent>
  </Dialog>;
}
