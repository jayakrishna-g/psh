/**
 * Fetches for the Open VSX theme search (Settings → Appearance → Add theme).
 *
 * In the main process rather than the renderer: the renderer's CSP does not
 * reach the internet, and a VSIX download redirects from open-vsx.org to its
 * storage host, a hop CSP would check separately. Here every hop is checked
 * against a fixed host list before it is followed, session cookies are never
 * sent, and Chromium's network stack keeps the system proxy settings. The
 * request comes in as a factory (Electron's net.request, from ipc/open-vsx)
 * so this module never imports electron.
 */

import type { OpenVsxFetchRequest, OpenVsxFetchResult } from '../../shared/open-vsx.js';

/** Where a request may start. */
const OPEN_VSX_API_HOST = 'open-vsx.org';
/** Where it may be redirected: the API itself and the host its files are served from. */
const OPEN_VSX_HOSTS: ReadonlySet<string> = new Set([OPEN_VSX_API_HOST, 'openvsx.eclipsecontent.org']);
/** The largest thing the renderer ever accepts (a VSIX); everything else is capped lower there. */
export const OPEN_VSX_MAX_BYTES = 20 * 1024 * 1024;
const MAX_REDIRECTS = 5;
const REQUEST_TIMEOUT_MS = 60_000;

export function isAllowedOpenVsxUrl(value: string, { redirect }: { redirect: boolean }): boolean {
  try {
    const url = new URL(value);
    if (url.protocol !== 'https:' || url.username || url.password || url.port) return false;
    const host = url.hostname.toLowerCase();
    return redirect ? OPEN_VSX_HOSTS.has(host) : host === OPEN_VSX_API_HOST;
  } catch {
    return false;
  }
}

/** The parts of Electron's ClientRequest this uses, so tests can drive it. */
type OpenVsxClientRequest = {
  on(event: 'redirect', listener: (statusCode: number, method: string, redirectUrl: string) => void): unknown;
  on(event: 'response', listener: (response: OpenVsxIncomingMessage) => void): unknown;
  on(event: 'error', listener: (error: Error) => void): unknown;
  followRedirect(): void;
  abort(): void;
  end(): void;
};

type OpenVsxIncomingMessage = {
  statusCode: number;
  headers: Record<string, string | string[]>;
  on(event: 'data', listener: (chunk: Buffer) => void): unknown;
  on(event: 'end', listener: () => void): unknown;
  on(event: 'error', listener: (error: Error) => void): unknown;
};

export type OpenVsxRequestFactory = (options: {
  url: string;
  method: 'GET' | 'HEAD';
  redirect: 'manual';
  useSessionCookies: false;
  credentials: 'omit';
}) => OpenVsxClientRequest;

function declaredLength(headers: Record<string, string | string[]>): number | null {
  const raw = headers['content-length'];
  const value = Number(Array.isArray(raw) ? raw[0] : raw);
  return raw !== undefined && Number.isFinite(value) && value >= 0 ? value : null;
}

/**
 * One Open VSX request. A body over the cap is not read: the result carries
 * its size and no body, and the renderer turns that into its own "too large"
 * message, as it does for a declared Content-Length.
 */
export function fetchOpenVsx(
  { url, method = 'GET' }: OpenVsxFetchRequest,
  request: OpenVsxRequestFactory,
): Promise<OpenVsxFetchResult> {
  if (!isAllowedOpenVsxUrl(url, { redirect: false })) {
    return Promise.reject(new Error('Only open-vsx.org can be fetched for themes.'));
  }
  return new Promise((resolve, reject) => {
    let settled = false;
    let redirects = 0;
    const client = request({ url, method, redirect: 'manual', useSessionCookies: false, credentials: 'omit' });
    const finish = (outcome: () => void) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      outcome();
    };
    const fail = (message: string) => {
      client.abort();
      finish(() => reject(new Error(message)));
    };
    const timer = setTimeout(() => fail('Open VSX took too long to respond.'), REQUEST_TIMEOUT_MS);

    client.on('redirect', (_status, _method, redirectUrl) => {
      redirects += 1;
      if (redirects > MAX_REDIRECTS) return fail('Open VSX redirected too many times.');
      if (!isAllowedOpenVsxUrl(redirectUrl, { redirect: true })) {
        return fail('Open VSX redirected to an unexpected host.');
      }
      client.followRedirect();
    });
    client.on('response', (response) => {
      const status = response.statusCode;
      const contentLength = declaredLength(response.headers);
      if (method === 'HEAD') {
        client.abort();
        return finish(() => resolve({ status, contentLength, body: null }));
      }
      if (contentLength !== null && contentLength > OPEN_VSX_MAX_BYTES) {
        client.abort();
        return finish(() => resolve({ status, contentLength, body: null }));
      }
      const chunks: Buffer[] = [];
      let received = 0;
      response.on('data', (chunk) => {
        if (settled) return;
        received += chunk.byteLength;
        if (received > OPEN_VSX_MAX_BYTES) {
          client.abort();
          return finish(() => resolve({ status, contentLength: received, body: null }));
        }
        chunks.push(chunk);
      });
      response.on('end', () =>
        finish(() => resolve({ status, contentLength: received, body: new Uint8Array(Buffer.concat(chunks)) })),
      );
      response.on('error', (error) => fail(`Open VSX could not be reached: ${error.message}`));
    });
    client.on('error', (error) => fail(`Open VSX could not be reached: ${error.message}`));
    client.end();
  });
}
