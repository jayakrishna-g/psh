import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { CircleAlertIcon, LoaderIcon, LogInIcon, RefreshCwIcon } from 'lucide-react';
import { Button } from '@/ui/button';
import { getElectronAPI } from '@/lib/rpc';
import { useHostedChatNavigationStore } from '@/features/chat-mode/state/hosted-chat-navigation';
import { applyMode } from '@/lib/themes';
import { hslComponents } from '@/lib/theme/hsl-components';
import { postMessage, useAuthFlow } from '@/providers/host-state-provider';
import { useCloudAccount } from '@/providers/cloud-account';
import { settleSync } from '@/lib/settle';

/** Cooldown after syncing the hosted webview cookie — prevents auth redirect loops. */
const HOSTED_AUTH_TRIGGER_COOLDOWN_MS = 15_000;
const MAX_HOSTED_SESSION_SYNC_ATTEMPTS = 3;
const HOSTED_CHAT_REAUTH_ERROR = 'The hosted chat session needs a fresh desktop login.';
const HOSTED_CHAT_SESSION_STUCK_ERROR =
  'Hosted chat could not accept your desktop session. Use Code mode for MR Hub and local development.';

type WebviewElement = HTMLElement & {
  src: string;
  loadURL: (url: string) => Promise<void>;
  reload: () => void;
  stop: () => void;
  goBack: () => void;
  goForward: () => void;
  canGoBack: () => boolean;
  canGoForward: () => boolean;
  executeJavaScript: <T = unknown>(code: string) => Promise<T>;
  setZoomFactor: (factor: number) => void;
};

type ChatWebviewProps = {
  webClientUrl: string | null;
  onSwitchToCode?: () => void;
  onOpenSettings?: () => void;
};

type WebviewStatus = 'preparing' | 'ready' | 'error';
type DesktopEmbedCommand =
  | { type: 'mode'; mode: 'code' | 'chat' }
  | { type: 'navigation'; direction: 'back' | 'forward' }
  | { type: 'login' }
  | { type: 'settings' }
  | { type: 'theme'; mode: 'light' | 'dark' };

const WEBCLIENT_SESSION_PARTITION = 'persist:webclient';
const DESKTOP_EMBED_COMMAND_EVENT = 'cairnly-desktop-embed-command';
const DESKTOP_THEME_VARIABLES = [
  '--background',
  '--foreground',
  '--card',
  '--card-foreground',
  '--popover',
  '--popover-foreground',
  '--primary',
  '--primary-foreground',
  '--secondary',
  '--secondary-foreground',
  '--muted',
  '--muted-foreground',
  '--accent',
  '--accent-foreground',
  '--destructive',
  '--destructive-foreground',
  '--border',
  '--input',
  '--ring',
  '--success',
  '--warning',
  '--info',
  '--chart-1',
  '--chart-2',
  '--chart-3',
  '--chart-4',
  '--chart-5',
  '--sidebar-background',
  '--sidebar',
  '--sidebar-foreground',
  '--sidebar-muted-foreground',
  '--sidebar-primary',
  '--sidebar-primary-foreground',
  '--sidebar-accent',
  '--sidebar-accent-foreground',
  '--sidebar-border',
  '--sidebar-ring',
  '--scrollbar-thumb',
  '--scrollbar-thumb-hover',
  '--font-sans',
  '--font-mono',
  '--radius',
];

function buildEmbeddedChatUrl(baseUrl: string, path: string): string {
  const normalized = baseUrl.replace(/\/+$/, '');
  const normalizedPath = path.startsWith('/') ? path : `/${path}`;
  const url = new URL(`${normalized}${normalizedPath}`);
  url.searchParams.set('embed', 'desktop');
  url.searchParams.set('chrome', 'sidebar');
  url.searchParams.set('desktopTheme', '1');
  url.searchParams.set('desktopControls', 'sidebar');
  return url.toString();
}

function hostedPathFromUrl(url: string, webClientUrl: string): string | null {
  if (!sameOrigin(url, webClientUrl)) return null;
  try {
    const parsed = new URL(url);
    return `${parsed.pathname}${parsed.search}`;
  } catch {
    return null;
  }
}

function sameOrigin(left: string, right: string): boolean {
  try {
    return new URL(left).origin === new URL(right).origin;
  } catch {
    return false;
  }
}

function isHostedAuthUrl(url: string, webClientUrl: string): boolean {
  if (!sameOrigin(url, webClientUrl)) return false;
  try {
    const pathname = new URL(url).pathname.replace(/\/+$/, '');
    return pathname === '/auth/login' || pathname.startsWith('/api/auth/login');
  } catch {
    return false;
  }
}

function isExternalNavigation(url: string, webClientUrl: string): boolean {
  if (!/^https?:\/\//i.test(url)) return false;
  return !sameOrigin(url, webClientUrl);
}

function isDesktopLoginRequiredError(error: string | null): boolean {
  if (!error) return false;
  return (
    error === HOSTED_CHAT_REAUTH_ERROR
    || error === HOSTED_CHAT_SESSION_STUCK_ERROR
    || /not authenticated/i.test(error)
  );
}

function isDesktopLoginActive(status: string): boolean {
  return status === 'starting_runtime' || status === 'opening_browser' || status === 'waiting';
}

function asWebview(el: WebviewElement | null): WebviewElement | null {
  if (!el) return null;
  if (typeof el.loadURL !== 'function') return null;
  return el;
}

function isDesktopEmbedCommand(value: unknown): value is DesktopEmbedCommand {
  if (!value || typeof value !== 'object') return false;
  const command = value as Partial<DesktopEmbedCommand>;
  if (command.type === 'mode') {
    return command.mode === 'code' || command.mode === 'chat';
  }
  if (command.type === 'navigation') {
    return command.direction === 'back' || command.direction === 'forward';
  }
  if (command.type === 'login') {
    return true;
  }
  if (command.type === 'settings') {
    return true;
  }
  if (command.type === 'theme') {
    return command.mode === 'light' || command.mode === 'dark';
  }
  return false;
}

function readDesktopThemeVariables(): Record<string, string> {
  const styles = getComputedStyle(document.documentElement);
  const background = styles.getPropertyValue('--background').trim();
  const variables: Record<string, string> = {};
  // Tokens are whole colours now (T3 Code's model); the web client still
  // completes shadcn's bare `H S% L%` with its own hsl(var(--token)).
  for (const name of DESKTOP_THEME_VARIABLES) {
    const value = hslComponents(styles.getPropertyValue(name), background);
    if (value) variables[name] = value;
  }
  if (!variables['--sidebar-background'] && variables['--sidebar']) {
    variables['--sidebar-background'] = variables['--sidebar'];
  }
  if (!variables['--sidebar'] && variables['--sidebar-background']) {
    variables['--sidebar'] = variables['--sidebar-background'];
  }
  return variables;
}

function readDesktopThemeMode(): 'light' | 'dark' {
  return document.documentElement.classList.contains('dark') ? 'dark' : 'light';
}

function safeCanGoBack(webview: WebviewElement): boolean {
  try {
    return Boolean(webview.canGoBack?.());
  } catch {
    return false;
  }
}

function safeCanGoForward(webview: WebviewElement): boolean {
  try {
    return Boolean(webview.canGoForward?.());
  } catch {
    return false;
  }
}

function loadWebviewUrl(
  webview: WebviewElement,
  url: string,
  onError?: () => void,
): void {
  try {
    void webview.loadURL(url).catch(() => {
      onError?.();
    });
  } catch {
    onError?.();
  }
}

export function ChatWebview({ webClientUrl, onSwitchToCode, onOpenSettings }: ChatWebviewProps) {
  const { t } = useTranslation('chat');
  const webviewRef = useRef<WebviewElement | null>(null);
  const domReadyRef = useRef(false);
  const lastLoadedUrlRef = useRef<string | null>(null);
  const desktopLoginRequestedRef = useRef(false);
  const desktopLoginReachedBrowserRef = useRef(false);
  const lastHostedAuthTriggerAtRef = useRef(0);
  const hostedSessionSyncAttemptsRef = useRef(0);
  // The hosted web client signs in with the Cairnly Cloud account, not the local user.
  const user = useCloudAccount();
  const [status, setStatus] = useState<WebviewStatus>('preparing');
  const [error, setError] = useState<string | null>(null);
  const [bridgePreloadPath, setBridgePreloadPath] = useState<string | null>(null);
  const [retryKey, setRetryKey] = useState(0);
  const [desktopLoginRequested, setDesktopLoginRequested] = useState(false);
  const [desktopLoginSawActive, setDesktopLoginSawActive] = useState(false);
  const authFlow = useAuthFlow();
  const desktopLoginActive = isDesktopLoginActive(authFlow.status);
  const targetPath = useHostedChatNavigationStore((state) => state.targetPath);
  const targetRevision = useHostedChatNavigationStore((state) => state.targetRevision);
  const backRevision = useHostedChatNavigationStore((state) => state.backRevision);
  const forwardRevision = useHostedChatNavigationStore((state) => state.forwardRevision);
  const setCurrentHostedPath = useHostedChatNavigationStore((state) => state.setCurrentHostedPath);
  const setBrowserHistoryState = useHostedChatNavigationStore((state) => state.setBrowserHistoryState);

  const applyDesktopThemePatch = useCallback((navigation?: { canGoBack: boolean; canGoForward: boolean }) => {
    const wv = asWebview(webviewRef.current);
    if (!wv) return;
    const payload = {
      version: 1,
      controls: 'sidebar',
      theme: {
        mode: readDesktopThemeMode(),
        variables: readDesktopThemeVariables(),
      },
      navigation: navigation ?? {
        canGoBack: safeCanGoBack(wv),
        canGoForward: safeCanGoForward(wv),
      },
    } as const;
    const script = `
      (() => {
        const payload = ${JSON.stringify(payload)};
        const root = document.documentElement;
        root.dataset.desktopEmbed = 'true';
        root.dataset.desktopTheme = 'true';
        root.dataset.desktopControls = payload.controls;
        root.classList.toggle('dark', payload.theme.mode === 'dark');
        window.__CAIRNLY_DESKTOP_EMBED__ = payload;
        try {
          window.sessionStorage.setItem('cairnly:desktop-embed-payload', JSON.stringify(payload));
        } catch {}
        for (const [name, value] of Object.entries(payload.theme.variables)) {
          root.style.setProperty(name, value);
        }
        window.dispatchEvent(new CustomEvent('cairnly-desktop-embed-payload', { detail: payload }));
      })();
    `;
    try {
      void wv.executeJavaScript(script).catch(() => {});
    } catch {
      /* Electron only allows this after dom-ready; later ready events retry. */
    }
  }, []);

  const embeddedUrl = useMemo(() => {
    if (!webClientUrl) return null;
    try {
      return buildEmbeddedChatUrl(webClientUrl, targetPath);
    } catch {
      return null;
    }
  }, [targetPath, webClientUrl]);

  useEffect(() => {
    let cancelled = false;

    async function prepare() {
      if (!webClientUrl) {
        if (!cancelled) {
          setStatus('error');
          setError(t('chat_webview_url_not_configured'));
        }
        return;
      }
      try {
        buildEmbeddedChatUrl(webClientUrl, '/chat/new');
      } catch {
        if (!cancelled) {
          setStatus('error');
          setError(t('chat_webview_url_invalid'));
        }
        return;
      }

      setStatus('preparing');
      setError(null);
      setBridgePreloadPath(null);
      setDesktopLoginRequested(false);
      setDesktopLoginSawActive(false);
      desktopLoginRequestedRef.current = false;
      desktopLoginReachedBrowserRef.current = false;
      domReadyRef.current = false;
      lastLoadedUrlRef.current = null;

      const [result, preloadPath] = await Promise.all([
        getElectronAPI().prepareWebClientSession(webClientUrl),
        getElectronAPI().getWebClientBridgePreloadPath(),
      ]);
      if (cancelled) return;
      if (!result.ok) {
        setStatus('error');
        setError(result.error ?? t('chat_webview_prepare_failed'));
        return;
      }
      hostedSessionSyncAttemptsRef.current = 0;
      lastHostedAuthTriggerAtRef.current = Date.now();
      if (!preloadPath) {
        setStatus('error');
        setError(t('chat_webview_bridge_unavailable'));
        return;
      }
      setBridgePreloadPath(preloadPath);
      setStatus('ready');
    }

    void prepare();
    return () => {
      cancelled = true;
    };
  }, [retryKey, t, webClientUrl]);

  useEffect(() => {
    return () => {
      /* webview may already be detached */
      settleSync(() => {
        asWebview(webviewRef.current)?.stop();
      });
    };
  }, []);

  useEffect(() => {
    if (status !== 'ready' || !embeddedUrl) return;
    const wv = asWebview(webviewRef.current);
    if (!wv) return;
    if (!domReadyRef.current || lastLoadedUrlRef.current === embeddedUrl) return;
    loadWebviewUrl(wv, embeddedUrl, () => {
      setStatus('error');
      setError('Could not load the hosted chat route.');
    });
  }, [embeddedUrl, status, targetRevision]);

  useEffect(() => {
    if (status !== 'ready' || backRevision === 0) return;
    const wv = asWebview(webviewRef.current);
    if (!wv || !safeCanGoBack(wv)) return;
    try {
      wv.goBack();
    } catch {
      /* webview may still be attaching */
    }
  }, [backRevision, status]);

  useEffect(() => {
    if (status !== 'ready' || forwardRevision === 0) return;
    const wv = asWebview(webviewRef.current);
    if (!wv || !safeCanGoForward(wv)) return;
    try {
      wv.goForward();
    } catch {
      /* webview may still be attaching */
    }
  }, [forwardRevision, status]);

  useEffect(() => {
    if (status !== 'ready') return;
    const observer = new MutationObserver(() => {
      applyDesktopThemePatch();
    });
    observer.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ['class', 'style'],
    });
    return () => observer.disconnect();
  }, [applyDesktopThemePatch, status]);

  const retryHostedChat = useCallback(() => {
    setDesktopLoginRequested(false);
    setDesktopLoginSawActive(false);
    desktopLoginRequestedRef.current = false;
    desktopLoginReachedBrowserRef.current = false;
    hostedSessionSyncAttemptsRef.current = 0;
    setRetryKey((key) => key + 1);
  }, []);

  const markHostedSessionStuck = useCallback(() => {
    setStatus('error');
    setError(HOSTED_CHAT_SESSION_STUCK_ERROR);
    if (onSwitchToCode) {
      onSwitchToCode();
    }
  }, [onSwitchToCode]);

  const syncHostedChatSession = useCallback(async (): Promise<boolean> => {
    if (!webClientUrl) return false;
    const result = await getElectronAPI().prepareWebClientSession(webClientUrl);
    if (!result.ok) return false;
    lastHostedAuthTriggerAtRef.current = Date.now();
    return true;
  }, [webClientUrl]);

  const reloadHostedChatAfterSync = useCallback(async (): Promise<boolean> => {
    if (Date.now() - lastHostedAuthTriggerAtRef.current < HOSTED_AUTH_TRIGGER_COOLDOWN_MS) {
      return false;
    }
    hostedSessionSyncAttemptsRef.current += 1;
    if (hostedSessionSyncAttemptsRef.current > MAX_HOSTED_SESSION_SYNC_ATTEMPTS) {
      markHostedSessionStuck();
      return false;
    }

    const synced = await syncHostedChatSession();
    if (!synced) {
      if (hostedSessionSyncAttemptsRef.current >= MAX_HOSTED_SESSION_SYNC_ATTEMPTS) {
        markHostedSessionStuck();
      }
      return false;
    }

    const wv = asWebview(webviewRef.current);
    if (wv && embeddedUrl && domReadyRef.current) {
      setStatus('ready');
      setError(null);
      loadWebviewUrl(wv, embeddedUrl);
      return true;
    }

    setStatus('preparing');
    setError(null);
    setRetryKey((key) => key + 1);
    return true;
  }, [embeddedUrl, markHostedSessionStuck, syncHostedChatSession]);

  const requestDesktopLogin = useCallback((options?: { force?: boolean }) => {
    if (desktopLoginRequestedRef.current || desktopLoginActive) return;
    // Desktop is already signed in — the hosted webview just needs a cookie refresh.
    if (user) {
      void reloadHostedChatAfterSync();
      return;
    }
    desktopLoginRequestedRef.current = true;
    desktopLoginReachedBrowserRef.current = false;
    setDesktopLoginRequested(true);
    setDesktopLoginSawActive(false);
    const force = options?.force ?? true;
    postMessage({ type: 'login', force });
  }, [desktopLoginActive, reloadHostedChatAfterSync, user]);

  const triggerDesktopLoginForHostedAuth = useCallback(() => {
    if (user && webClientUrl) {
      void reloadHostedChatAfterSync();
      return;
    }

    /* webview may already be navigating away */
    settleSync(() => {
      asWebview(webviewRef.current)?.stop();
    });
    setStatus('error');
    setError(HOSTED_CHAT_REAUTH_ERROR);
    requestDesktopLogin({ force: true });
  }, [reloadHostedChatAfterSync, requestDesktopLogin, user, webClientUrl]);

  const handleDesktopCommand = useCallback((command: unknown, webview: WebviewElement): void => {
    if (!isDesktopEmbedCommand(command)) return;
    if (command.type === 'mode') {
      if (command.mode === 'code') {
        onSwitchToCode?.();
      }
      return;
    }
    if (command.type === 'login') {
      if (user) {
        void reloadHostedChatAfterSync();
        return;
      }
      triggerDesktopLoginForHostedAuth();
      return;
    }
    if (command.type === 'settings') {
      onOpenSettings?.();
      return;
    }
    if (command.type === 'theme') {
      applyMode(command.mode);
      requestAnimationFrame(() => applyDesktopThemePatch());
      return;
    }
    if (command.direction === 'back' && safeCanGoBack(webview)) {
      webview.goBack();
    }
    if (command.direction === 'forward' && safeCanGoForward(webview)) {
      webview.goForward();
    }
  }, [applyDesktopThemePatch, onOpenSettings, onSwitchToCode, reloadHostedChatAfterSync, triggerDesktopLoginForHostedAuth, user]);

  useEffect(() => {
    if (!desktopLoginRequested) return;
    if (desktopLoginActive) {
      if (authFlow.status === 'waiting') {
        desktopLoginReachedBrowserRef.current = true;
      }
      setDesktopLoginSawActive(true);
      return;
    }
    if (authFlow.status === 'error' || authFlow.status === 'timeout') {
      desktopLoginRequestedRef.current = false;
      desktopLoginReachedBrowserRef.current = false;
      setDesktopLoginRequested(false);
      setDesktopLoginSawActive(false);
      setStatus('error');
      setError(authFlow.message ?? 'Desktop sign-in did not complete.');
      return;
    }
    if (desktopLoginSawActive && authFlow.status === 'idle') {
      const shouldRetryHostedChat = desktopLoginReachedBrowserRef.current;
      desktopLoginRequestedRef.current = false;
      desktopLoginReachedBrowserRef.current = false;
      setDesktopLoginRequested(false);
      setDesktopLoginSawActive(false);
      if (shouldRetryHostedChat) {
        setRetryKey((key) => key + 1);
      }
    }
  }, [
    authFlow.message,
    authFlow.status,
    desktopLoginActive,
    desktopLoginRequested,
    desktopLoginSawActive,
  ]);

  useEffect(() => {
    if (status !== 'ready') return;
    const wv = asWebview(webviewRef.current);
    if (!wv) {
      setStatus('error');
      setError('Webview is unavailable. Restart the desktop app.');
      return;
    }

    const updateHistoryState = () => {
      const nextHistoryState = {
        canGoBack: safeCanGoBack(wv),
        canGoForward: safeCanGoForward(wv),
      };
      setBrowserHistoryState(nextHistoryState);
      applyDesktopThemePatch(nextHistoryState);
    };
    const markWebviewReady = () => {
      domReadyRef.current = true;
      lastLoadedUrlRef.current = wv.src || embeddedUrl;
      // Match the main BrowserWindow's 110% default zoom so the embedded
      // chat sits at the same scale as the rest of the app. Re-applied on
      // every dom-ready/did-stop-loading because the webview can navigate
      // (back/forward, did-fail-load reloads) and zoom resets per-document.
      try { wv.setZoomFactor(1.1); } catch { /* webview not yet initialised */ }
      updateHistoryState();
    };
    const onDidNavigate = (event: Event) => {
      const next = (event as unknown as { url?: string }).url;
      if (!next || !webClientUrl) return;
      lastLoadedUrlRef.current = next;
      if (isHostedAuthUrl(next, webClientUrl)) {
        triggerDesktopLoginForHostedAuth();
        return;
      }
      const hostedPath = hostedPathFromUrl(next, webClientUrl);
      if (hostedPath) {
        setCurrentHostedPath(hostedPath);
      }
      updateHistoryState();
    };
    const onFailLoad = (event: Event) => {
      const ev = event as unknown as {
        errorCode?: number;
        errorDescription?: string;
        isMainFrame?: boolean;
      };
      if (ev.isMainFrame === false) return;
      if (ev.errorCode === -3) return;
      setStatus('error');
      setError(ev.errorDescription ?? t('chat_webview_load_failed'));
    };
    const onNewWindow = (event: Event) => {
      const ev = event as unknown as {
        url?: string;
        preventDefault?: () => void;
      };
      if (!ev.url || !webClientUrl) return;
      ev.preventDefault?.();
      if (isHostedAuthUrl(ev.url, webClientUrl)) {
        triggerDesktopLoginForHostedAuth();
        return;
      }
      if (isExternalNavigation(ev.url, webClientUrl)) {
        void getElectronAPI().openExternalUrl(ev.url);
      } else {
        loadWebviewUrl(wv, ev.url);
      }
    };
    const onWillNavigate = (event: Event) => {
      const ev = event as unknown as {
        url?: string;
        preventDefault?: () => void;
      };
      if (!ev.url || !webClientUrl) return;
      if (isHostedAuthUrl(ev.url, webClientUrl)) {
        ev.preventDefault?.();
        triggerDesktopLoginForHostedAuth();
        return;
      }
      if (!isExternalNavigation(ev.url, webClientUrl)) return;
      ev.preventDefault?.();
      void getElectronAPI().openExternalUrl(ev.url);
    };
    const onIpcMessage = (event: Event) => {
      const ev = event as unknown as { channel?: string; args?: unknown[] };
      if (ev.channel !== DESKTOP_EMBED_COMMAND_EVENT) return;
      handleDesktopCommand(ev.args?.[0], wv);
    };

    wv.addEventListener('did-navigate', onDidNavigate as EventListener);
    wv.addEventListener('did-navigate-in-page', onDidNavigate as EventListener);
    wv.addEventListener('dom-ready', markWebviewReady as EventListener);
    wv.addEventListener('did-stop-loading', markWebviewReady as EventListener);
    wv.addEventListener('did-fail-load', onFailLoad as EventListener);
    wv.addEventListener('new-window', onNewWindow as EventListener);
    wv.addEventListener('will-navigate', onWillNavigate as EventListener);
    wv.addEventListener('ipc-message', onIpcMessage as EventListener);
    return () => {
      domReadyRef.current = false;
      wv.removeEventListener('did-navigate', onDidNavigate as EventListener);
      wv.removeEventListener('did-navigate-in-page', onDidNavigate as EventListener);
      wv.removeEventListener('dom-ready', markWebviewReady as EventListener);
      wv.removeEventListener('did-stop-loading', markWebviewReady as EventListener);
      wv.removeEventListener('did-fail-load', onFailLoad as EventListener);
      wv.removeEventListener('new-window', onNewWindow as EventListener);
      wv.removeEventListener('will-navigate', onWillNavigate as EventListener);
      wv.removeEventListener('ipc-message', onIpcMessage as EventListener);
    };
  }, [applyDesktopThemePatch, handleDesktopCommand, setBrowserHistoryState, setCurrentHostedPath, status, t, triggerDesktopLoginForHostedAuth, webClientUrl]);

  if (status !== 'ready' || !embeddedUrl || !bridgePreloadPath) {
    const desktopLoginRequired =
      status === 'error' && isDesktopLoginRequiredError(error);
    const waitingForDesktopLogin = desktopLoginRequired && desktopLoginRequested && desktopLoginActive;
    const headline = status === 'preparing'
      ? t('chat_webview_preparing')
      : waitingForDesktopLogin
        ? t('chat_webview_waiting_desktop_sign_in')
        : desktopLoginRequired
          ? t('chat_webview_sign_in_required')
          : t('chat_webview_unavailable');
    const detail = waitingForDesktopLogin
      ? authFlow.message ?? t('chat_webview_finish_sign_in_detail')
      : status === 'error' && desktopLoginRequired
        ? t('chat_webview_fresh_session_detail')
        : error;
    return (
      <div className="flex h-full min-h-80 items-center justify-center rounded-md border border-border bg-card/40 px-6">
        <div className="max-w-sm text-center">
          {status === 'preparing' ? (
            <LoaderIcon className="mx-auto mb-3 h-5 w-5 animate-spin text-muted-foreground" />
          ) : (
            <CircleAlertIcon className="mx-auto mb-3 h-5 w-5 text-destructive" />
          )}
          <p className="text-sm font-medium text-foreground">
            {headline}
          </p>
          {detail && (
            <p className="mt-2 text-xs leading-5 text-muted-foreground">{detail}</p>
          )}
          {status === 'error' && (
            <div className="mt-4 flex flex-wrap items-center justify-center gap-2">
              {desktopLoginRequired ? (
                <>
                  <Button
                    variant="default"
                    size="sm"
                    className="gap-1.5"
                    onClick={requestDesktopLogin}
                    disabled={desktopLoginActive}
                  >
                    {desktopLoginActive ? (
                      <LoaderIcon className="h-3.5 w-3.5 animate-spin" />
                    ) : (
                      <LogInIcon className="h-3.5 w-3.5" />
                    )}
                    {desktopLoginActive ? t('chat_webview_waiting_sign_in') : t('chat_webview_sign_in_again')}
                  </Button>
                  <Button
                    variant="ghost"
                    size="sm"
                    className="gap-1.5"
                    onClick={retryHostedChat}
                    disabled={desktopLoginActive}
                  >
                    <RefreshCwIcon className="h-3.5 w-3.5" />
                    {t('retry')}
                  </Button>
                  {onSwitchToCode && (
                    <Button
                      variant="ghost"
                      size="sm"
                      onClick={onSwitchToCode}
                    >
                      {t('prompt_code')}
                    </Button>
                  )}
                </>
              ) : (
                <Button
                  variant="outline"
                  size="sm"
                  className="gap-1.5"
                  onClick={retryHostedChat}
                >
                  <RefreshCwIcon className="h-3.5 w-3.5" />
                  {t('retry')}
                </Button>
              )}
            </div>
          )}
        </div>
      </div>
    );
  }

  return (
    <div className="h-full min-h-0 flex-1 overflow-hidden bg-background">
      {React.createElement('webview', {
        ref: webviewRef as unknown as React.RefObject<HTMLElement>,
        src: embeddedUrl,
        partition: WEBCLIENT_SESSION_PARTITION,
        preload: bridgePreloadPath,
        style: { width: '100%', height: '100%', display: 'inline-flex' },
        allowpopups: 'true',
      })}
    </div>
  );
}
