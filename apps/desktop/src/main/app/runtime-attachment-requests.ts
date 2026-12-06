import type { BeforeSendResponse, OnBeforeSendHeadersListenerDetails, Session, WebContents } from 'electron';
import { runtimeAuthHeaders, runtimeClientIdentity } from 'cairnly-runtime-bindings/node';

type RuntimeEndpoint = { runtimeUrl: string | null; connected: boolean };
type ResolveRuntime = (workspaceId: string) => Promise<RuntimeEndpoint>;

/** Authenticate Chromium's native attachment requests; the runtime serves all bytes. */
export async function authorizeRuntimeAttachmentRequest(
  request: OnBeforeSendHeadersListenerDetails,
  renderer: WebContents | null,
  resolveRuntime: ResolveRuntime,
  rendererUrl: string,
): Promise<BeforeSendResponse> {
  const url = new URL(request.url);
  const match = /^\/api\/workspaces\/([^/]+)\/scratchpad\/(?:drafts|chats)\/[^/]+\/items\/[^/]+\/content$/.exec(url.pathname);
  if (!match) return {};

  // Browser panels and embedded pages must never acquire the app's credentials.
  // Direct iframe navigations cover HTML/PDF; fetch/image/media originate in
  // the app's main frame. Requests from inside an attached document are denied.
  if (
    !renderer || renderer.isDestroyed() || request.webContentsId !== renderer.id
    || !request.frame
    || (request.frame !== renderer.mainFrame
      && !(request.resourceType === 'subFrame' && request.frame.parent === renderer.mainFrame))
    || !['GET', 'HEAD', 'OPTIONS'].includes(request.method)
  ) return { cancel: true };

  const expectedPage = new URL(rendererUrl);
  const currentPage = new URL(renderer.getURL());
  if (currentPage.protocol !== expectedPage.protocol
    || currentPage.host !== expectedPage.host
    || (expectedPage.protocol === 'file:' && currentPage.pathname !== expectedPage.pathname)) {
    return { cancel: true };
  }

  const endpoint = await resolveRuntime(decodeURIComponent(match[1]!));
  if (!endpoint.connected || !endpoint.runtimeUrl) return { cancel: true };
  const runtimeUrl = endpoint.runtimeUrl.replace(/\/+$/, '');
  if (url.origin !== new URL(runtimeUrl).origin || url.username || url.password) {
    return { cancel: true };
  }

  // Renderer fetches carry client/auth headers, so Chromium first asks the
  // runtime for CORS permission. Do not cancel that request or add credentials.
  if (request.method === 'OPTIONS') return {};

  const identity = runtimeClientIdentity();
  const headers = { ...request.requestHeaders };
  for (const name of Object.keys(headers)) {
    if (name.toLowerCase() === 'authorization' || name.toLowerCase().startsWith('x-cairnly-client-')) {
      delete headers[name];
    }
  }
  return {
    requestHeaders: {
      ...headers,
      ...runtimeAuthHeaders(runtimeUrl),
      'X-Cairnly-Client-Name': identity.name,
      'X-Cairnly-Client-Version': identity.version,
      'X-Cairnly-Client-Variant': identity.variant,
    },
  };
}

export function installRuntimeAttachmentRequests(
  session: Session,
  getRenderer: () => WebContents | null,
  resolveRuntime: ResolveRuntime,
  rendererUrl: string,
): void {
  session.webRequest.onBeforeSendHeaders(
    { urls: ['http://127.0.0.1:*/*', 'http://localhost:*/*'] },
    (request, callback) => {
      void authorizeRuntimeAttachmentRequest(request, getRenderer(), resolveRuntime, rendererUrl)
        .then(callback, () => callback({ cancel: true }));
    },
  );
}
