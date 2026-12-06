import { httpResponse as baseHttpResponse } from "psh-runtime-bindings/http";
import { runtimeAuthHeaders } from "psh-runtime-bindings/runtime-auth";
import { runtimeClientIdentity } from "psh-runtime-bindings/client-identity";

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
        request.headers.set("X-psh-Client-Name", identity.name);
        request.headers.set("X-psh-Client-Version", identity.version);
        request.headers.set("X-psh-Client-Variant", identity.variant);
      },
    ],
  },
});
