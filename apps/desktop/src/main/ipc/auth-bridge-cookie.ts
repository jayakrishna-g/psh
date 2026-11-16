export type WebClientAuthCookie = {
  url: string;
  name: 'auth_token';
  value: string;
  path: '/';
  httpOnly: true;
  secure: boolean;
  sameSite: 'lax';
  expirationDate: number;
};

export const WEBCLIENT_SESSION_PARTITION = 'persist:webclient';
export const AUTH_COOKIE_NAME = 'auth_token';
export const COOKIE_MAX_AGE_SECONDS = 60 * 60 * 24 * 30;

export function parseWebClientOrigin(raw: string): URL | null {
  try {
    const url = new URL(raw);
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
    return url;
  } catch {
    return null;
  }
}

export function isSameWebClientOrigin(requestedUrl: string, configuredUrl: string): boolean {
  const requestedOrigin = parseWebClientOrigin(requestedUrl);
  const configuredOrigin = parseWebClientOrigin(configuredUrl);
  return Boolean(
    requestedOrigin &&
    configuredOrigin &&
    requestedOrigin.origin === configuredOrigin.origin,
  );
}

export function buildWebClientAuthCookie(
  webClientUrl: string,
  token: string,
  nowMs: number = Date.now(),
): WebClientAuthCookie | null {
  const originUrl = parseWebClientOrigin(webClientUrl);
  if (!originUrl) return null;
  return {
    url: originUrl.origin,
    name: AUTH_COOKIE_NAME,
    value: token,
    path: '/',
    httpOnly: true,
    secure: originUrl.protocol === 'https:',
    sameSite: 'lax',
    expirationDate: Math.floor(nowMs / 1000) + COOKIE_MAX_AGE_SECONDS,
  };
}
