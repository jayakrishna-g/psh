import { httpResponse as baseHttpResponse } from "cairnly-runtime-bindings/http";
import { runtimeAuthHeaders } from "cairnly-runtime-bindings/runtime-auth";
import { runtimeClientIdentity } from "cairnly-runtime-bindings/client-identity";

/** Raw responses for downloads, custom protocols and lifecycle probes.
 * Preserve caller-owned status handling, timeouts and retries. Only registered
 * runtime origins receive runtime credentials; external services keep their own auth.
 * JSON runtime APIs should use runtimeJson/runtimeResponse instead.
 */
export const httpResponse = baseHttpResponse.extend({
  retry: 0,
  timeout: false,
  throwHttpErrors: false,
  hooks: {
    beforeRequest: [
      ({ request }) => {
        const endpoint = new URL(request.url);
        if (!["http:", "https:"].includes(endpoint.protocol)) return;
        const headers = runtimeAuthHeaders(endpoint.origin);
        if (!headers.Authorization) return;
        const identity = runtimeClientIdentity();
        request.headers.set("Authorization", headers.Authorization);
        request.headers.set("X-Cairnly-Client-Name", identity.name);
        request.headers.set("X-Cairnly-Client-Version", identity.version);
        request.headers.set("X-Cairnly-Client-Variant", identity.variant);
      },
    ],
  },
});
