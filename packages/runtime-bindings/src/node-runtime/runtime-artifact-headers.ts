// JFrog redirects Chromium's browser identity to its HTML UI, even for JSON
// and binary URLs. Identify these requests as artifact downloads while keeping
// the host's configured transport, proxy and certificate handling.
export const RUNTIME_ARTIFACT_HEADERS = { 'user-agent': 'Cairnly-Runtime-Downloader/1' };
