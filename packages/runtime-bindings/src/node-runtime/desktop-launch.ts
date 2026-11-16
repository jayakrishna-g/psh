const URI_SCHEME_RE = /^[a-z][a-z0-9+.-]*$/i;

export function workspaceProtocolScheme(appId: string): string {
  return appId.endsWith('.desktop') ? appId : `${appId}.desktop`;
}

export function buildWorkspaceDeepLink(scheme: string, workspacePath: string): string {
  if (!URI_SCHEME_RE.test(scheme)) {
    throw new Error(`Invalid workspace URL scheme '${scheme}'.`);
  }
  const url = new URL(`${scheme}://open-workspace`);
  url.searchParams.set('path', workspacePath);
  return url.toString();
}
