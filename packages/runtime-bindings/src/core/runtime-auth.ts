import { runtimeProcessContext } from './runtime-context.js';

function normalizeRuntimeUrl(runtimeUrl: string): string {
  return runtimeUrl.trim().replace(/\/+$/, '');
}

export function configureRuntimeAuthToken(
  token: string | null | undefined,
  runtimeUrl?: string | null,
): void {
  const context = runtimeProcessContext();
  const normalizedToken = typeof token === 'string' && token.length > 0 ? token : null;
  if (runtimeUrl) {
    const key = normalizeRuntimeUrl(runtimeUrl);
    const tokens = context.authTokensByUrl ?? new Map<string, string>();
    context.authTokensByUrl = tokens;
    if (normalizedToken) tokens.set(key, normalizedToken);
    else tokens.delete(key);
    return;
  }
  context.authToken = normalizedToken;
}

export function runtimeAuthTokenForUrl(runtimeUrl?: string | null): string | null {
  const context = runtimeProcessContext();
  if (!runtimeUrl) return context.authToken ?? null;
  return context.authTokensByUrl?.get(normalizeRuntimeUrl(runtimeUrl)) ?? null;
}

export function runtimeAuthHeaders(runtimeUrl?: string | null): Record<string, string> {
  const token = runtimeAuthTokenForUrl(runtimeUrl);
  return token ? { Authorization: `Bearer ${token}` } : {};
}

export function runtimeSocketAuth(runtimeUrl?: string | null): Record<string, string> {
  const token = runtimeAuthTokenForUrl(runtimeUrl);
  return token ? { token } : {};
}
