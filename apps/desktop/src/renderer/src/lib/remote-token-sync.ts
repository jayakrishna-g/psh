/**
 * Carry the desktop's on-device PATs to a remote runtime.
 *
 * GitLab and Harness tokens live in each runtime's own Fernet-encrypted store
 * under its data dir — deliberately never in Mongo. A workspace on a remote
 * host runs against that host's runtime, so without this the agent there has
 * no GitLab or Harness credential: `mr_hub__*` fails with "GitLab token not
 * connected", Harness pipeline lookups fail, and anything shelling out to the
 * GitLab API 401s. Git itself keeps working, which makes the gap easy to miss
 * — the checkout embeds its own `oauth2:` credential in the remote URL.
 *
 * Call this wherever a remote runtime becomes reachable. It no-ops for local
 * runtimes, and is deliberately not memoized: connects are rare, and a rotated
 * token must reach the host on the next connect rather than being skipped as
 * "already synced".
 */

import { syncMrHubTokensToRuntime } from '@/features/mr-hub/api';

export async function ensureRemoteRuntimeTokens(
  localRuntimeUrl: string | null | undefined,
  remoteRuntimeUrl: string | null | undefined,
): Promise<void> {
  if (!localRuntimeUrl || !remoteRuntimeUrl) return;
  if (localRuntimeUrl === remoteRuntimeUrl) return;
  await syncMrHubTokensToRuntime(localRuntimeUrl, remoteRuntimeUrl);
}

/**
 * Fire-and-forget form for UI paths that must stay responsive (navigation,
 * connect notices). A failure leaves the host without tokens rather than
 * blocking the user; the next connect retries.
 */
export function ensureRemoteRuntimeTokensInBackground(
  localRuntimeUrl: string | null | undefined,
  remoteRuntimeUrl: string | null | undefined,
): void {
  void ensureRemoteRuntimeTokens(localRuntimeUrl, remoteRuntimeUrl).catch(() => null);
}
