export type RemoteRuntimeEndpoint = {
  runtimeUrl: string | null;
};

export function findHostIdForRuntime(
  requestUrl: string,
  endpoints: Iterable<readonly [string, RemoteRuntimeEndpoint]>,
): string | null {
  const requestOrigin = runtimeOrigin(requestUrl);
  if (!requestOrigin) return null;
  for (const [hostId, endpoint] of endpoints) {
    if (endpoint.runtimeUrl && runtimeOrigin(endpoint.runtimeUrl) === requestOrigin) {
      return hostId;
    }
  }
  return null;
}

function runtimeOrigin(value: string): string | null {
  try {
    return new URL(value).origin;
  } catch {
    return null;
  }
}
