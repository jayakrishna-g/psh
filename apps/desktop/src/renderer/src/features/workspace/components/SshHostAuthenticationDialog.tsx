import { useCallback, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { ServerIcon } from 'lucide-react';
import type { PtyCreateOpts, RemoteHostWithStatus } from '@/lib/rpc';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from '@/ui/dialog';
import { SshConnectionTerminal } from './SshConnectionTerminal';

type AuthenticationState = 'connecting' | 'authenticated' | 'error';

type SshHostAuthenticationDialogProps = {
  host: RemoteHostWithStatus | null;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onConnect: (hostId: string) => Promise<void>;
};

export function SshHostAuthenticationDialog({
  host,
  open,
  onOpenChange,
  onConnect,
}: SshHostAuthenticationDialogProps) {
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      {open && host && (
        <SshHostAuthenticationContent
          key={host.id}
          host={host}
          onOpenChange={onOpenChange}
          onConnect={onConnect}
        />
      )}
    </Dialog>
  );
}

function SshHostAuthenticationContent({ host, onOpenChange, onConnect }: Omit<SshHostAuthenticationDialogProps, 'open' | 'host'> & { host: RemoteHostWithStatus }) {
  const { t } = useTranslation('workspace');
  const [attempt, setAttempt] = useState(0);
  const [state, setState] = useState<AuthenticationState>('connecting');
  const [error, setError] = useState<string | null>(null);
  const target = useMemo<Extract<PtyCreateOpts, { type: 'ssh' }> | null>(() => (
    host
      ? {
          type: 'ssh',
          sessionMode: 'authentication',
          host: host.host,
          user: host.user || undefined,
          port: host.port,
          identityFile: host.identityFile,
          configAlias: host.configAlias,
        }
      : null
  ), [host]);

  const handleAuthenticated = useCallback(() => {
    if (!host) return;
    setState('authenticated');
    setError(null);
    // The host owns the authenticated process; closing this view does not stop it.
    onOpenChange(false);
    void onConnect(host.id).catch(() => undefined);
  }, [host, onConnect, onOpenChange]);

  const handleExit = useCallback((code: number) => {
    setError(t('ssh_terminal_exited', { code }));
    setState('error');
  }, [t]);

  const handleRetry = useCallback(() => {
    setError(null);
    setState('connecting');
    setAttempt((value) => value + 1);
  }, []);

  const targetLabel = host?.configAlias || host?.label || host?.host || '';
  const statusLabel = state === 'error'
    ? t('connection_failed')
    : state === 'authenticated'
      ? t('ssh_authenticated')
      : t('ssh_authenticating');

  return (
      <DialogContent className="gap-0 overflow-y-auto border-border/80 bg-card p-0 sm:max-w-xl">
        <DialogHeader className="space-y-0 border-b border-border/60 px-4 py-3 pr-12 text-left">
          <div className="flex min-w-0 items-center gap-2.5">
            <span className="flex h-8 w-8 shrink-0 items-center justify-center rounded-md bg-muted text-muted-foreground">
              <ServerIcon className="h-4 w-4" aria-hidden="true" />
            </span>
            <div className="min-w-0 flex-1">
              <DialogTitle
                className="truncate text-sm font-semibold leading-5"
                title={t('ssh_connect_title', { host: targetLabel })}
              >
                {t('ssh_connect_title', { host: targetLabel })}
              </DialogTitle>
              <DialogDescription className="mt-0.5 truncate text-xs leading-4">
                {t('ssh_connect_description')}
              </DialogDescription>
            </div>
          </div>
        </DialogHeader>

        <div className="h-[min(300px,48vh)] min-h-56 min-w-0">
          {target && (
            <SshConnectionTerminal
              key={`${host?.id ?? 'host'}:${attempt}`}
              target={target}
              state={state}
              statusLabel={statusLabel}
              connectingMessage={t('ssh_terminal_connecting', { host: targetLabel })}
              authenticatedMessage={t('ssh_terminal_authenticated')}
              connectedMessage={t('ssh_terminal_ready')}
              exitedMessage={(code) => t('ssh_terminal_exited', { code })}
              retryLabel={t('retry')}
              onAuthenticated={() => void handleAuthenticated()}
              onExit={handleExit}
              onRetry={handleRetry}
            />
          )}
        </div>
        {error && (
          <p role="alert" className="border-t border-border/60 px-4 py-2.5 text-xs text-destructive">
            {error}
          </p>
        )}
      </DialogContent>
  );
}
