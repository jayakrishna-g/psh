import { configureRuntimeFetch } from 'cairnly-runtime-bindings/http';
import { httpResponse } from '../../shared/http';

/**
 * One egress path for every HTTP request the Electron main process makes.
 *
 * The main process has two network stacks and they disagree about the
 * corporate network. Node's global `fetch` (undici) verifies against Node's
 * bundled Mozilla roots — not the Windows store, so an enterprise root that
 * IT deployed through Group Policy is unknown to it — and it ignores
 * `HTTPS_PROXY` / `NO_PROXY` entirely unless a dispatcher is installed, which
 * nothing here does. Electron's `net.fetch` is Chromium: the OS trust store,
 * the system proxy (including PAC), and a connection pool that Chromium heals
 * on network transitions. During the 2026-09-07 CorpLink incident the updater,
 * which rides Chromium, reached the gateway in the same second that every
 * Node-side request from the same machine failed — that contrast is exactly
 * the difference between these two stacks.
 *
 * So requests that leave the machine go through Chromium, and requests to the
 * local runtime stay on Node. Loopback stays on Node deliberately: a PAC
 * script can route anything, and the one thing that must never be proxied is
 * the app talking to its own daemon on 127.0.0.1.
 *
 * Every `fetch(` in `src/main` goes through {@link desktopFetch}; a test scans
 * the tree so a new call site cannot quietly pick the wrong stack.
 */

export type FetchLike = typeof fetch;

export type DesktopFetchDeps = {
  /** Node's fetch. Used for loopback, and as the fallback before Chromium is up. */
  nodeFetch: FetchLike;
  /** Chromium's fetch, or `null` while it is unavailable (app not ready, no Electron). */
  chromiumFetch: () => Promise<FetchLike | null>;
  /** Called once per process when a remote request had to fall back to Node. */
  onNodeFallback?: (url: string) => void;
};

const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]', '::1', '0.0.0.0']);
const CREDENTIAL_HEADERS = [
  'authorization', 'proxy-authorization', 'cookie', 'private-token', 'job-token',
  'x-api-key', 'api-key', 'x-auth-token',
];

function urlOf(input: RequestInfo | URL): string {
  if (typeof input === 'string') return input;
  if (input instanceof URL) return input.href;
  return input.url;
}

/** Whether a request targets this machine — the runtime daemon, an SSH tunnel, a dev server. */
export function isLoopbackUrl(input: RequestInfo | URL): boolean {
  let hostname: string;
  try {
    hostname = new URL(urlOf(input)).hostname.toLowerCase();
  } catch {
    return false;
  }
  return LOOPBACK_HOSTS.has(hostname) || hostname.endsWith('.localhost') || /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(hostname);
}

export function createDesktopFetch(deps: DesktopFetchDeps): FetchLike {
  let warnedFallback = false;
  return async (input, init) => {
    if (isLoopbackUrl(input)) {
      return deps.nodeFetch(input, init);
    }
    const chromium = await deps.chromiumFetch();
    if (chromium) {
      return chromium(input, init);
    }
    if (!warnedFallback) {
      warnedFallback = true;
      deps.onNodeFallback?.(urlOf(input));
    }
    return deps.nodeFetch(input, init);
  };
}

type ElectronNet = {
  app?: { isReady?: () => boolean };
  net?: { fetch?: (input: string | Request, init?: RequestInit) => Promise<Response> };
};

let electronModule: ElectronNet | null | undefined;

/**
 * Electron is loaded lazily so this module can be imported — and every module
 * that uses it can be unit-tested — under plain Node, where `electron`
 * resolves to the binary's path rather than the API.
 */
async function chromiumFetch(): Promise<FetchLike | null> {
  if (electronModule === undefined) {
    try {
      electronModule = (await import('electron')) as unknown as ElectronNet;
    } catch {
      electronModule = null;
    }
  }
  const { app, net } = electronModule ?? {};
  if (typeof net?.fetch !== 'function' || !app?.isReady?.()) {
    // `net` is only usable once the app is ready; before that, Chromium's
    // network service does not exist yet.
    return null;
  }
  const chromium = net.fetch.bind(net);
  return (input, init) => {
    const request = new Request(input, init);
    // net.fetch does not strip Authorization on cross-origin redirects like
    // Node fetch does. Credential-bearing API calls must use canonical URLs;
    // never hand a redirect target their headers or replay a credential body.
    // Anonymous artifact redirects retain Chromium's normal behavior.
    const authenticated = request.credentials === 'include'
      || CREDENTIAL_HEADERS.some(header => request.headers.has(header));
    return chromium(request, {
      credentials: request.credentials === 'include' ? 'include' : 'omit',
      redirect: authenticated ? 'error' : request.redirect,
    });
  };
}

/** The process-wide fetch: loopback on Node, everything else on Chromium. */
export const desktopFetch: FetchLike = createDesktopFetch({
  // Looked up per call, not captured: tests stub `globalThis.fetch` to
  // intercept runtime traffic, and that must keep working.
  nodeFetch: (input, init) => globalThis.fetch(input, init),
  chromiumFetch,
  onNodeFallback: (url) => {
    console.warn(
      `[desktop-fetch] Chromium network stack unavailable; ${new URL(url).host} was fetched with Node's stack (bundled CA store, no system proxy)`,
    );
  },
});

/** Authenticated Ky requests with desktop network routing. */
export const desktopHttp = httpResponse.extend({ fetch: desktopFetch });

// Includes requests made indirectly by runtime-bindings.
configureRuntimeFetch(desktopFetch);
