/** One request the theme search makes to Open VSX, through the main process. */
export type OpenVsxFetchRequest = { url: string; method?: 'GET' | 'HEAD' };

/**
 * Its outcome. `body` is null for a HEAD request and for a body over the
 * main process's cap, in which case `contentLength` says how large it was.
 */
export type OpenVsxFetchResult = { status: number; contentLength: number | null; body: Uint8Array | null };
