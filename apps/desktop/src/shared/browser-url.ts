import type { BrowserSearchEngine } from './browser-library-types.js';
export const DEFAULT_BROWSER_URL = 'about:blank';
export const isBrowserNewTab = (url: string): boolean =>
  url === DEFAULT_BROWSER_URL;

const EXPLICIT_SCHEME = /^[a-z][a-z\d+.-]*:\/\//i;

export const browserSearchUrl = (
  query: string,
  engine: BrowserSearchEngine = 'google',
): string =>
  `${engine === 'duckduckgo' ? 'https://duckduckgo.com/?q=' : engine === 'bing' ? 'https://www.bing.com/search?q=' : 'https://www.google.com/search?q='}${encodeURIComponent(query)}`;

/** Classify the authority separately from its path, query and fragment. */
export function looksLikeUrl(input: string): boolean {
  const value = input.trim();
  if (!value) return false;
  if (EXPLICIT_SCHEME.test(value)) return true;
  if (/\s/.test(value)) return false;
  const authority = value.replace(/^\/\//, '').split(/[/?#]/, 1)[0];
  try {
    const { hostname } = new URL(`https://${value.replace(/^\/\//, '')}`);
    return (
      hostname === 'localhost' ||
      hostname.endsWith('.localhost') ||
      hostname.startsWith('[') ||
      authority.includes('.') ||
      /:\d+$/.test(authority)
    );
  } catch {
    return false;
  }
}

/** A host:port is not a URI scheme; loopback development servers use HTTP. */
export function normalizeUrl(input: string): string {
  const value = input.trim();
  if (!value) return DEFAULT_BROWSER_URL;
  if (EXPLICIT_SCHEME.test(value)) return value;
  if (value.startsWith('//')) return `https:${value}`;
  const { hostname } = new URL(`https://${value}`);
  const loopback =
    hostname === 'localhost' ||
    hostname.endsWith('.localhost') ||
    /^127\./.test(hostname) ||
    hostname === '0.0.0.0' ||
    hostname === '[::1]' ||
    hostname === '[::]';
  return `${loopback ? 'http' : 'https'}://${value}`;
}

/** Resolve omnibox text using the same host rules as native navigation. */
export function resolveQuery(
  input: string,
  engine: BrowserSearchEngine = 'google',
): string {
  const value = input.trim();
  if (!value) return DEFAULT_BROWSER_URL;
  return looksLikeUrl(value)
    ? normalizeUrl(value)
    : browserSearchUrl(value, engine);
}
