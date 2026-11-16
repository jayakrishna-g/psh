import { useEffect, useLayoutEffect, useRef } from 'react';
import { Terminal } from '@xterm/xterm';
import { FitAddon } from '@xterm/addon-fit';
import {
  CheckIcon,
  CircleXIcon,
  LoaderIcon,
  RefreshCwIcon,
  TerminalIcon,
} from 'lucide-react';
import {
  SSH_AUTHENTICATION_READY_SEQUENCE,
  getElectronAPI,
  type PtyCreateOpts,
} from '@/lib/rpc';
import { cn } from '@/lib/utils';
import { Button } from '@/ui/button';
import { observeThemeChanges } from '@/lib/theme-colors';
import { buildTerminalTheme, terminalFontFamily } from '@/features/terminal/lib/terminal-theme';

type SshTarget = Extract<PtyCreateOpts, { type: 'ssh' }>;

type ConnectionTerminalState = 'connecting' | 'authenticated' | 'connected' | 'error';

type SshConnectionTerminalProps = {
  target: SshTarget;
  state: ConnectionTerminalState;
  statusLabel: string;
  connectingMessage: string;
  authenticatedMessage: string;
  connectedMessage: string;
  exitedMessage: (code: number) => string;
  retryLabel: string;
  onAuthenticated: () => void;
  onExit: (code: number) => void;
  onRetry: () => void;
};

function terminalTarget(target: SshTarget): string {
  return target.configAlias || (target.user ? `${target.user}@${target.host}` : target.host);
}

export function SshConnectionTerminal({
  target,
  state,
  statusLabel,
  connectingMessage,
  authenticatedMessage,
  connectedMessage,
  exitedMessage,
  retryLabel,
  onAuthenticated,
  onExit,
  onRetry,
}: SshConnectionTerminalProps) {
  const containerRef = useRef<HTMLDivElement>(null);
  const terminalRef = useRef<Terminal | null>(null);
  const attachmentRef = useRef<{ key: string; id: string; mounted: boolean } | null>(null);
  const authenticatedRef = useRef(false);
  const stoppedRef = useRef(false);
  const onAuthenticatedRef = useRef(onAuthenticated);
  const onExitRef = useRef(onExit);
  const onRetryRef = useRef(onRetry);
  const targetRef = useRef(target);
  const messagesRef = useRef({ connectingMessage, authenticatedMessage, exitedMessage });
  const targetKey = [
    target.configAlias ?? '',
    target.user ?? '',
    target.host,
    target.port ?? '',
    target.identityFile ?? '',
  ].join('::');

  useLayoutEffect(() => {
    onAuthenticatedRef.current = onAuthenticated;
    onExitRef.current = onExit;
    onRetryRef.current = onRetry;
    targetRef.current = target;
    messagesRef.current = { connectingMessage, authenticatedMessage, exitedMessage };
  });

  useEffect(() => {
    const api = getElectronAPI();
    const container = containerRef.current;
    if (!container) return;

    let attachment = attachmentRef.current;
    if (!attachment || attachment.key !== targetKey) {
      attachment = { key: targetKey, id: `ssh-auth-${crypto.randomUUID()}`, mounted: true };
      attachmentRef.current = attachment;
    }
    attachment.mounted = true;
    const ptyId = attachment.id;
    const activeTarget = targetRef.current;
    let disposed = false;
    let markerTail = '';
    authenticatedRef.current = false;
    stoppedRef.current = false;
    const term = new Terminal({
      // The app's code font and colours, as every other terminal uses them.
      fontFamily: terminalFontFamily(),
      fontSize: 13, // T3 Code's code size, as code blocks and the file viewer use
      letterSpacing: 0,
      lineHeight: 1.25,
      cursorBlink: true,
      cursorStyle: 'bar',
      scrollback: 2_000,
      theme: buildTerminalTheme(),
    });
    terminalRef.current = term;
    const fitAddon = new FitAddon();
    term.loadAddon(fitAddon);
    term.open(container);
    fitAddon.fit();
    term.writeln(`\x1b[90m$ ssh ${terminalTarget(activeTarget)}\x1b[0m`);
    term.writeln(`\x1b[90m${messagesRef.current.connectingMessage}\x1b[0m`);

    const input = term.onData((data) => {
      if (!authenticatedRef.current && !stoppedRef.current) {
        api.ptyWrite(ptyId, data);
      }
    });
    const receiveData = (data: string) => {
      if (disposed) return;
      term.write(data);
      const combined = markerTail + data;
      if (!authenticatedRef.current && combined.includes(SSH_AUTHENTICATION_READY_SEQUENCE)) {
        authenticatedRef.current = true;
        term.options.disableStdin = true;
        term.write(`\r\n\x1b[32m${messagesRef.current.authenticatedMessage}\x1b[0m\r\n`);
        onAuthenticatedRef.current();
      }
      markerTail = combined.slice(-(SSH_AUTHENTICATION_READY_SEQUENCE.length - 1));
    };
    const unsubscribeData = api.onPtyData((id, data) => { if (id === ptyId) receiveData(data); });
    const unsubscribeExit = api.onPtyExit((id, code) => {
      if (id !== ptyId || disposed || stoppedRef.current) return;
      stoppedRef.current = true;
      term.options.disableStdin = true;
      if (!authenticatedRef.current) {
        term.write(`\r\n\x1b[31m${messagesRef.current.exitedMessage(code)}\x1b[0m\r\n`);
        onExitRef.current(code);
      }
    });

    const resizeObserver = new ResizeObserver(() => {
      requestAnimationFrame(() => {
        if (disposed) return;
        try {
          fitAddon.fit();
          api.ptyResize(ptyId, term.cols, term.rows);
        } catch {
          // The panel can briefly be zero-sized while its surface changes.
        }
      });
    });
    resizeObserver.observe(container);
    const stopThemeSync = observeThemeChanges(() => {
      term.options.theme = buildTerminalTheme();
      term.options.fontFamily = terminalFontFamily();
    });

    void api.ptyCreate(ptyId, {
      ...activeTarget,
      sessionMode: 'authentication',
      lifetime: 'pane',
      name: terminalTarget(activeTarget),
      cols: term.cols,
      rows: term.rows,
    }).then((result) => {
      if (disposed) return;
      if (!result.ok) {
        stoppedRef.current = true;
        term.options.disableStdin = true;
        // `result.error` is the reason the terminal never started — most of
        // the time the only reason anyone will ever get. Printing a made-up
        // exit code instead is how "File not found: ssh" reached a user as
        // "SSH exited with code -1", which reads as a network problem and
        // sent them to check their firewall and their VPN.
        term.write(`\r\n\x1b[31m${result.error || messagesRef.current.exitedMessage(-1)}\x1b[0m\r\n`);
        onExitRef.current(-1);
        return;
      }
      if (result.replay) receiveData(result.replay);
      term.focus();
    });

    return () => {
      disposed = true;
      resizeObserver.disconnect();
      stopThemeSync();
      input.dispose();
      unsubscribeData();
      unsubscribeExit();
      // StrictMode immediately reattaches the same view. A real unmount or
      // target change still releases it, cancelling only pending authentication.
      attachment.mounted = false;
      queueMicrotask(() => { if (!attachment.mounted) api.ptyKill(ptyId); });
      term.dispose();
      terminalRef.current = null;
    };
  }, [targetKey]);

  useEffect(() => {
    if ((state !== 'connected' && state !== 'error') || stoppedRef.current) return;
    stoppedRef.current = true;
    const term = terminalRef.current;
    if (term && state === 'connected') {
      term.options.disableStdin = true;
      term.write(`\r\n\x1b[32m${connectedMessage}\x1b[0m\r\n`);
    }
    const attachment = attachmentRef.current;
    if (attachment) getElectronAPI().ptyKill(attachment.id);
  }, [connectedMessage, state]);

  const StatusIcon = state === 'connected'
    ? CheckIcon
    : state === 'error'
      ? CircleXIcon
      : LoaderIcon;

  return (
    <div className="flex h-full min-h-0 flex-col bg-background">
      <div className="flex h-9 shrink-0 items-center gap-2 border-b border-border bg-card px-3">
        <TerminalIcon className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
        <span className="min-w-0 flex-1 truncate text-xs font-medium text-foreground">
          {terminalTarget(target)}
        </span>
        <span className={cn(
          'inline-flex shrink-0 items-center gap-1.5 text-xs',
          state === 'connected' && 'text-success',
          state === 'error' && 'text-destructive',
          (state === 'connecting' || state === 'authenticated') && 'text-muted-foreground',
        )}>
          <StatusIcon className={cn('h-3 w-3', state !== 'connected' && state !== 'error' && 'animate-spin')} />
          {statusLabel}
        </span>
        {state === 'error' && (
          <Button
            variant="ghost"
            size="icon"
            className="h-6 w-6 text-muted-foreground hover:bg-hover hover:text-foreground"
            title={retryLabel}
            onClick={() => onRetryRef.current()}
          >
            <RefreshCwIcon className="h-3.5 w-3.5" />
          </Button>
        )}
      </div>
      <div ref={containerRef} className="min-h-0 flex-1 px-2 py-2" />
    </div>
  );
}
